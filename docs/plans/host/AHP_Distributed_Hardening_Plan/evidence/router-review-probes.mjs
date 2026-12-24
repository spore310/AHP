import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const repo = resolve(process.argv[2] ?? process.cwd());
const base = pathToFileURL(repo + "/");
const expected = {
  "src/host/helpers/routing/router.ts": "1218bcdc9326b28ffbc9e32d0f85516d321494a3ca74c6ccd7e7c60896118aaa",
  "src/host/helpers/routing/order.ts": "d1d38a434c9c3ec3521e5fd654611b5d561b5515c1debd5022bd2a3babcf766a",
  "src/host/constants.ts": "9e83fc4e61fd018a97007c2e0940dc83e9e1873e43c4dad6c6636966b87bea18",
};
for (const [path, hash] of Object.entries(expected)) {
  const actual = createHash("sha256").update(fs.readFileSync(new URL(path, base), "utf8").replace(/\r\n/g, "\n")).digest("hex");
  if (actual !== hash) throw new Error("Baseline source mismatch: " + path + ". Inspect the current candidate; do not treat this historical probe as a current test.");
}
const compile = (path, names, values, result) => {
  const source = fs.readFileSync(new URL(path, base), "utf8");
  const js = stripTypeScriptTypes(source, { mode: "strip" })
    .replace(/^import .*?;\s*$/gm, "").replace(/^export /gm, "");
  return new Function(...names, js + "\nreturn " + result + ";")(...values);
};
class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}
const codes = { InvalidParams: -32602, InternalError: -32603 };
const order = compile("src/host/helpers/routing/order.ts", [], [], "createOrderGate");
const constants = compile("src/host/constants.ts", [], [], "({ HOST_FORWARDED_HEADER, HOST_FORWARDED_MAX_BYTES, HOST_PROOF_HEADER })");
const createHostRouter = compile("src/host/helpers/routing/router.ts",
  ["JsonRpcErrorCodes", "RpcError", "parseUnknownJson", "HOST_FORWARDED_HEADER", "HOST_FORWARDED_MAX_BYTES", "HOST_PROOF_HEADER", "bindDigest", "openHostLink", "routeUnavailable", "createOrderGate"],
  [codes, RpcError, JSON.parse, constants.HOST_FORWARDED_HEADER, constants.HOST_FORWARDED_MAX_BYTES, constants.HOST_PROOF_HEADER, () => "binding", () => {
    throw new Error("unexpected real transport");
  }, () => new RpcError(-32603, "Routed request unavailable"), order],
  "createHostRouter");

const ROOT = "ahp-root://";
const turn = async () => {
  for (let i = 0; i < 3; i++)
    await new Promise(setImmediate);
};
const row = (i) => ({ resource: "ahp-session:/s" + String(i).padStart(5, "0"), modifiedAt: "2026-11-26T00:00:00.000Z" });
async function fixture({ total = 1, failList = false } = {}) {
  const requests = [], frames = [], localCalls = [];
  let remoteSubscribed = false, syncWait = Promise.resolve({ version: 1 });
  const member = { hostId: "b", instanceId: "b-1", generation: "1", role: "active", endpoint: "ws://b.test/", capabilities: {}, policyRevision: 1 };
  const link = { hostId: "b", isOpen: () => true, pending: () => 0, close() {}, onClose() {}, notify() {
    return true;
  },
  async request(method, params) {
    requests.push({ method, params });
    if (method === "initialize") return { protocolVersion: "1.0.0", serverSeq: 0, snapshots: [] };
    if (method === "subscribe") {
      remoteSubscribed = true;
      return { snapshot: { channel: ROOT, state: { activeSessions: total } } };
    }
    if (method === "unsubscribe") {
      remoteSubscribed = false;
      return {};
    }
    if (method === "x-ahp-host/sync") return syncWait;
    if (method === "listSessions") {
      if (failList) throw new RpcError(-32603, "Routed request unavailable");
      const start = Number(params.cursor ?? 0), end = Math.min(total, start + params.limit);
      return { items: Array.from({ length: end - start }, (_, j) => row(start + j)), ...(end < total ? { nextCursor: String(end) } : {}) };
    }
    return {};
  } };
  const context = { connectionId: "public-1", send(message, guard) {
    if (guard && !guard()) return false;
    frames.push(message);
    return true;
  },
  close() {}, onClose() {}, isOpen: () => true, isSecurityCurrent: () => true };
  const router = createHostRouter({ admission: { hostId: "a", policy: { revision: 1 }, isMember: () => true, endpointAllowed: () => true, sign: () => "proof" },
    coordination: () => ({ hostId: "a", instanceId: "a-1", generation: "1", members: async () => [member], locate: async () => ({ hostId: "b" }) }),
    isLocal: () => false, settleLocal: async () => {}, connect: async () => link, requestTimeoutMs: 1000, maxPending: 16, maxLinksPerConnection: 8, orderTimeoutMs: 5000 });
  await router.wrapSetup({ prepare: async () => ({ isCurrent: () => true, release() {} }) }).prepare({
    handshake: { headers: {} }, fence: { connectionId: context.connectionId, connectionGeneration: 1 }, authRevision: "1", signal: new AbortController().signal });
  router.attach(context);
  const handlers = router.wrapHandlers({
    initialize: () => ({ protocolVersion: "1.0.0", serverSeq: 0, snapshots: [] }),
    subscribe: () => ({ snapshot: { channel: ROOT, state: { activeSessions: 0 } } }),
    unsubscribe: (params) => {
      localCalls.push({ method: "unsubscribe", params });
      return {};
    },
    listSessions: () => ({ items: [] }),
    fetchTurns: () => ({}),
  });
  async function call(method, params) {
    const settled = [];
    const invocation = { kind: "request", guardReply() {}, onReplySettled(fn) {
      settled.push(fn);
    } };
    try {
      return await handlers[method](params, context, invocation);
    } finally {
      for (const fn of settled)
        fn({ outcome: "success", responseSent: true });
    }
  }
  await call("initialize", { channel: ROOT, clientId: "c", protocolVersions: ["1.0.0"] });
  return { router, context, frames, requests, localCalls, call, remoteSubscribed: () => remoteSubscribed, setSync: (promise) => {
    syncWait = promise;
  } };
}

// The production router and order gate execute unchanged; external transport,
// admission and persistence are boundary fakes. This is not the repository test suite.
{
  const f = await fixture();
  await f.call("subscribe", { channel: ROOT });
  assert.equal(f.remoteSubscribed(), true);
  await f.call("unsubscribe", { channel: ROOT });
  const forwards = f.requests.filter((x) => x.method === "unsubscribe").length;
  assert.equal(forwards, 0);
  assert.equal(f.remoteSubscribed(), true);
  console.log(JSON.stringify({ case: "root-unsubscribe", localUnsubscribes: f.localCalls.length, remoteUnsubscribes: forwards, remoteStillSubscribed: f.remoteSubscribed() }));
  f.router.close();
}
{
  const f = await fixture({ total: 1001 });
  let cursor, returned = 0, pages = 0;
  do {
    const p = await f.call("listSessions", { channel: ROOT, limit: 100, ...(cursor ? { cursor } : {}) });
    returned += p.items.length;
    cursor = p.nextCursor;
    pages++;
  } while (cursor && pages < 15);
  assert.equal(returned, 1000);
  assert.equal(cursor, undefined);
  console.log(JSON.stringify({ case: "catalogue-truncation", available: 1001, returned, pages, hasNextCursor: cursor !== undefined }));
  f.router.close();
}
{
  const f = await fixture({ failList: true });
  const p = await f.call("listSessions", { channel: ROOT, limit: 100 });
  assert.deepEqual(p, { items: [] });
  console.log(JSON.stringify({ case: "catalogue-owner-failure", returned: p.items.length, success: true, hasNextCursor: p.nextCursor !== undefined }));
  f.router.close();
}
{
  const f = await fixture();
  await f.call("fetchTurns", { channel: "ahp-session:/remote" });
  const sync = Promise.withResolvers();
  f.setSync(sync.promise);
  let allowed = true, checks = 0;
  const message = { jsonrpc: "2.0", method: "action", params: { channel: "ahp-session:/local", serverSeq: 7, action: { type: "test", sensitive: "queued" } } };
  const queued = f.context.send(message, () => {
    checks++;
    return allowed;
  });
  await turn();
  assert.equal(f.frames.length, 0);
  allowed = false;
  sync.resolve({ version: 1 });
  await turn();
  assert.equal(queued, true);
  assert.equal(checks, 1);
  assert.equal(f.frames.length, 1);
  console.log(JSON.stringify({ case: "queued-final-admission", guardNowAllows: allowed, guardEvaluations: checks, delivered: f.frames.length }));
  f.router.close();
}
