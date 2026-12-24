import { AhpClient } from "@microsoft/agent-host-protocol/client";
import { connectPolicyTransport, createToolPolicyHost } from "./toolPolicyFixture";
import { afterEach, describe, expect, it } from "vitest";

import { SESSION_URI_PREFIX } from "@sessions";
import { ACTION_TYPE_SESSION_TITLE_CHANGED } from "@sessions/constants";
import type { AHPServerHandle } from "@websocket";

const hosts: AHPServerHandle[] = [];
const clients: AhpClient[] = [];

const nextEvent = async (
  events: AsyncIterableIterator<{ channel: string; event: { type: string; params?: unknown } }>,
  type: string,
  channel?: string,
): Promise<{ channel: string; event: { type: string; params?: unknown } }> => {
  const deadline = Date.now() + 1_000;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const next = await Promise.race([
      events.next(),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => {
          reject(new Error(`timed out waiting for ${type}`));
        }, remaining);
      }),
    ]);
    if (next.done === true) {
      throw new Error(`event stream ended before ${type}`);
    }
    if (next.value.event.type === type && (channel === undefined || next.value.channel === channel)) {
      return next.value;
    }
  }
  throw new Error(`timed out waiting for ${type}`);
};

const openClient = async (url: string, clientId: string): Promise<AhpClient> => {
  const transport = await connectPolicyTransport(url, "creator");
  const client = new AhpClient(transport);
  clients.push(client);
  client.connect();
  await client.initialize({
    clientId,
    protocolVersions: ["1.0.0"],
    initialSubscriptions: ["ahp-root://"],
  });
  return client;
};

afterEach(async () => {
  for (const client of clients.splice(0)) {
    await client.shutdown();
  }
  for (const host of hosts.splice(0)) {
    await host.stop();
  }
});

describe("SDK host baseline", () => {
  it("DH06-08 reports unsupported SDK reconnect and permits explicit snapshot resynchronization", async () => {
    const { host, sessionHeader } = await createToolPolicyHost([], { protectedViews: true, creatorView: true,
      roles: { creator: ["discover"] } });
    hosts.push(host);
    const address = await host.start();
    const url = `ws://127.0.0.1:${String(address.port)}/capacity`;
    const initial = await openClient(url, "reconcile-client");
    const channel = `${SESSION_URI_PREFIX}sdk-reconcile`;
    await initial.request("createSession", { channel, config: { "x-ahp-session-type": sessionHeader } });
    const { subscription } = await initial.subscribe(channel);
    await host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: ACTION_TYPE_SESSION_TITLE_CHANGED, title: "Before disconnect" } });
    const observed = await subscription.next();
    if (observed.done || observed.value.type !== "action") throw new Error("Expected the initial action");
    const cursor = observed.value.params.serverSeq;
    await initial.shutdown();
    for (const [index, title] of ["Missed one", "Missed two"].entries()) {
      await host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: index + 2, action: { type: ACTION_TYPE_SESSION_TITLE_CHANGED, title } });
    }
    const fresh = new AhpClient(await connectPolicyTransport(url, "creator"));
    clients.push(fresh);
    fresh.connect();
    await expect(fresh.reconnect({ clientId: "reconcile-client", lastSeenServerSeq: cursor, subscriptions: [channel] }))
      .rejects.toMatchObject({ code: -32600, message: "RPC error -32600: Connection not initialized" });
    // AhpClient.reconnect only reports the error; the caller must explicitly initialize and resubscribe.
    await fresh.initialize({ clientId: "reconcile-client", protocolVersions: ["1.0.0"] });
    const resync = await fresh.subscribe(channel);
    const snapshot = resync.result.snapshot;
    if (snapshot === undefined) throw new Error("Expected a resynchronization snapshot");
    expect(snapshot.state).toMatchObject({ title: "Missed two" });
    expect(snapshot.fromSeq).toBeGreaterThan(cursor);
  });

  it("lets two SDK clients observe the same created session and one rename", async () => {
    const { host, sessionHeader } = await createToolPolicyHost([], { protectedViews: true, creatorView: true,
      roles: { creator: ["discover"] } });
    hosts.push(host);
    const address = await host.start();
    const url = `ws://127.0.0.1:${String(address.port)}/capacity`;
    const creator = await openClient(url, "creator");
    const observer = await openClient(url, "observer");
    const creatorEvents = creator.events();
    const observerEvents = observer.events();
    const channel = `${SESSION_URI_PREFIX}sdk-shared`;

    const created = creator.request("createSession", { channel, config: { "x-ahp-session-type": sessionHeader } });
    await expect(nextEvent(creatorEvents, "sessionAdded")).resolves.toMatchObject({
      channel: "ahp-root://",
      event: { type: "sessionAdded" },
    });
    await expect(nextEvent(observerEvents, "sessionAdded")).resolves.toMatchObject({
      channel: "ahp-root://",
      event: { type: "sessionAdded" },
    });
    await created;

    await creator.subscribe(channel);
    await observer.subscribe(channel);
    await host.sessions.dispatchAction({ channel, clientId: "host", clientSeq: 1, action: { type: ACTION_TYPE_SESSION_TITLE_CHANGED, title: "Shared title" } });

    await expect(nextEvent(creatorEvents, "action", channel)).resolves.toMatchObject({
      channel,
      event: { type: "action" },
    });
    await expect(nextEvent(observerEvents, "action", channel)).resolves.toMatchObject({
      channel,
      event: { type: "action" },
    });
    expect(host.sessions.getSessionSnapshot(channel)?.state.title).toBe("Shared title");
  });
});
