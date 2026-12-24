import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { setTimeout as wait } from "node:timers/promises";
import type { WebSocketConnectionContext } from "@websocket";

import { createWebSocketServer } from "@websocket";

import { FrameLog, methodFrame, responseWithId } from "./helpers";

describe("deferred request queue", () => {
  it("DH02-10 settles immediate guarded delivery and refusal once on a single connection", async () => {
    const connected = Promise.withResolvers<WebSocketConnectionContext>();
    const server = createWebSocketServer({
      host: "127.0.0.1", port: 0, handlers: {},
      onConnection: (context) => { connected.resolve(context); },
    });
    const address = await server.start();
    const socket = new WebSocket(`ws://127.0.0.1:${String(address.port)}/`);
    const frames = new FrameLog(socket);
    try {
      const context = await connected.promise;
      const delivered = vi.fn();
      const refused = vi.fn();
      const notification = { jsonrpc: "2.0" as const, method: "delivery-test", params: {} };
      expect(context.send(notification, () => true, delivered)).toBe(true);
      expect(await frames.waitFor(methodFrame("delivery-test"))).toEqual(notification);
      expect(context.send(notification, () => false, refused)).toBe(false);
      await wait(50);
      expect(frames.frames.filter(methodFrame("delivery-test"))).toEqual([notification]);
      expect(delivered).toHaveBeenCalledExactlyOnceWith("delivered");
      expect(refused).toHaveBeenCalledExactlyOnceWith("refused");
    } finally {
      socket.terminate();
      await server.stop();
    }
  });

  it.each(["request", "notification"])("waits for asynchronous preparation of a %s", async (kind) => {
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const events: string[] = [];
    const server = createWebSocketServer({
      host: "127.0.0.1", port: 0,
      beforeDispatch: ({ method }) => {
        if (method === "work") {
          entered.resolve(undefined);
          return release.promise.then(() => {
            events.push("prepared");
          });
        }
      },
      handlers: { work: () => { events.push("handled"); }, ping: () => null },
    });
    const address = await server.start();
    const socket = new WebSocket(`ws://127.0.0.1:${String(address.port)}/`);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const frames = new FrameLog(socket);
      socket.send(JSON.stringify({ jsonrpc: "2.0", ...(kind === "request" ? { id: 1 } : {}), method: "work", params: {} }));
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: {} }));
      await entered.promise;
      release.resolve(undefined);
      await frames.waitFor(responseWithId(2));
      expect(events).toEqual(["prepared", "handled"]);
    } finally {
      release.resolve(undefined);
      socket.terminate();
      await server.stop();
    }
  });

  it("isolates a throwing completion matcher and preserves queued ordinary requests", async () => {
    const pending = Promise.withResolvers<null>();
    const matcherCalled = Promise.withResolvers<undefined>();
    const server = createWebSocketServer({
      host: "127.0.0.1", port: 0,
      handlers: { deferred: () => pending.promise, ping: () => null, complete: () => null },
      deferredRequestCompletionMethods: new Map([["deferred", {
        method: "complete",
        matches: () => {
          matcherCalled.resolve(undefined);
          throw new Error("Broken application callback");
        },
      }]]),
    });
    const address = await server.start();
    const socket = new WebSocket(`ws://127.0.0.1:${String(address.port)}/`);
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const frames = new FrameLog(socket);
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "deferred", params: {} }));
      socket.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping", params: {} }));
      socket.send(JSON.stringify({ jsonrpc: "2.0", method: "complete", params: {} }));
      await matcherCalled.promise;
      pending.resolve(null);
      await expect(frames.waitFor(responseWithId(1))).resolves.toMatchObject({ id: 1, result: null });
      await expect(frames.waitFor(responseWithId(2))).resolves.toMatchObject({ id: 2, result: null });
    } finally {
      pending.resolve(null);
      socket.terminate();
      await server.stop();
    }
  });
});
