import { Pool } from "pg";

// This child runs the ordinary host entrypoint. The parent can hold a returned SQL snapshot
// during refresh or caller setup and advance the receiving host's clock after sockets open.
const holds = new Map(["1", "2"].map((revision) => [revision, Promise.withResolvers<undefined>()]));
const wallClock = Date.now;
const setup = Promise.withResolvers<undefined>();
let holdSetup = false;
let offsetMs = 0;
Date.now = () => wallClock() + offsetMs;
process.on("message", (value: unknown) => {
  if (value === "advance-clock") offsetMs = 7_200_000;
  if (value === "hold-caller") {
    holdSetup = true;
    process.send?.("caller-armed");
  }
  if (value === "release-caller") setup.resolve(undefined);
  if (typeof value === "string") holds.get(value)?.resolve(undefined);
});
// eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply preserves the pool receiver.
const query = Pool.prototype.query;
Pool.prototype.query = new Proxy(query, {
  apply(original, pool: unknown, args: unknown[]) {
    const result: unknown = Reflect.apply(original, pool, args);
    if (holdSetup && typeof args[0] === "string" && args[0].includes("SELECT FROM example_authority a CROSS JOIN host_namespaces n")
      && Array.isArray(args[1]) && args[1][0] === "pm" && result instanceof Promise) {
      holdSetup = false;
      return result.then(async (response: unknown) => {
        process.send?.("caller-held");
        await setup.promise;
        return response;
      });
    }
    if (typeof args[0] !== "string" || !args[0].includes("a.revision::text AS source FROM host_namespaces") || !(result instanceof Promise)) return result;
    return result.then(async (response: { rows: { namespace: string }[] }) => {
      const revision = response.rows[0]?.namespace;
      const hold = revision && holds.get(revision);
      if (hold) {
        process.send?.("held-" + revision);
        await hold.promise;
        holds.delete(revision);
        process.send?.("released-" + revision);
      }
      return response;
    });
  },
});
await import("../../../../../examples/host/node");
