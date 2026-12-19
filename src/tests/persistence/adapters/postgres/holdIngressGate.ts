import { Pool } from "pg";
import { openHostLink, type HostLinkFactory } from "@host";
import { setExampleRoutingConnect } from "../../../../../examples/host/support";
import { createGates } from "../../../host/instrument";

// The ordinary example node uses the real links; only named replies are delayed.
const gates = createGates();
const holds = new Map<string, ReturnType<typeof gates.hold>>();
process.on("message", (message: unknown) => {
  if (typeof message !== "string") return;
  if (message.startsWith("hold ")) {
    const name = message.slice(5);
    const hold = gates.hold(name);
    holds.set(name, hold);
    void hold.reached.then(() => process.send?.({ event: "reached", name }));
    process.send?.({ event: "armed", name });
  } else if (message.startsWith("release ")) {
    const name = message.slice(8);
    holds.get(name)?.release();
    holds.delete(name);
    process.send?.({ event: "released", name });
  } else if (message === "release-all") {
    gates.releaseAll();
    holds.clear();
  }
});
const connect: HostLinkFactory = async (options) => {
  const link = await openHostLink({ ...options, onNotification: (message) => {
    options.onNotification(message);
    process.send?.({ event: "notification", hostId: options.hostId, message });
  } });
  return { ...link, request(method, params, after, ordered, timeoutMs) {
    return link.request(method, params, after, ordered, timeoutMs).then(async (result) => {
      const name = `reply:${method}`;
      if (gates.isHeld(name)) {
        process.send?.({ event: "reply", name, result });
        await gates.pass(name);
      }
      return result;
    });
  } };
};
// While "basis" is held this host keeps the authority basis it already installed.
// eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply preserves the pool receiver.
const query = Pool.prototype.query;
Pool.prototype.query = new Proxy(query, {
  apply(original, pool: unknown, args: unknown[]) {
    const result: unknown = Reflect.apply(original, pool, args);
    if (!gates.isHeld("basis") || typeof args[0] !== "string" || !args[0].includes("a.revision::text AS source FROM host_namespaces") || !(result instanceof Promise)) return result;
    return result.then(async (response: unknown) => {
      await gates.pass("basis");
      return response;
    });
  },
});
setExampleRoutingConnect(connect);
await import("../../../../../examples/host/node");
