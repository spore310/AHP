import type { AddressInfo } from "node:net";
import { JsonRpcErrorCodes } from "@microsoft/agent-host-protocol";
import { z } from "zod";
import { RpcError, parseUnknownJson } from "@jsonrpc";
import type { HostCoordination } from "@persistence/helpers/durability/types";
import { createWebSocketServer } from "@websocket/helpers/server";
import type { ConnectionSetupAdapter } from "@websocket/helpers/security/types";
import type { JsonRpcHandler, JsonRpcHandlers, WebSocketConnectionContext, WebSocketServerOptions } from "@websocket/types";
import { HOST_FORWARDED_HEADER, HOST_FORWARDED_MAX_BYTES, HOST_PROOF_HEADER } from "../../constants";
import { bindDigest, type HostAdmission, type VerifiedHost } from "../admission";
import { deliveryIdentity, type DeliveryIdentity } from "./link";

interface RelaySender {
  readonly sender: VerifiedHost;
  readonly coordination: HostCoordination;
}

const forwardedSchema = z.strictObject({
  v: z.literal(1), hop: z.literal(1),
  headers: z.record(z.string().max(256), z.union([z.string().max(8_192), z.array(z.string().max(8_192)).max(16)])),
  remoteAddress: z.string().max(128).optional(),
});
const syncSchema = z.strictObject({ version: z.literal(1) });
const unsubscribeSchema = z.strictObject({ version: z.literal(1), channel: z.string().min(1).max(2048) });
const admitSchema = z.union([
  z.strictObject({ version: z.literal(1), method: z.string().min(1).max(128), scope: z.string().min(1).max(2048), serverSeq: z.number() }),
  z.strictObject({ version: z.literal(1), method: z.string().min(1).max(128), digest: z.string().length(43) }),
]);
const deliveryKey = (identity: DeliveryIdentity): string =>
  JSON.stringify("digest" in identity ? [identity.method, identity.digest] : [identity.method, identity.scope, identity.serverSeq]);
const MAX_PENDING_DELIVERIES = 1_024;
const attachSchema = z.strictObject({ version: z.literal(1), agentKey: z.string().min(1).max(128), executionEpoch: z.string().regex(/^[1-9][0-9]{0,18}$/u) });
const single = (value: string | string[] | undefined): string | undefined => typeof value === "string" ? value : undefined;

export interface RelayListenerOptions extends Pick<WebSocketServerOptions, "host" | "port" | "path" | "tls" | "transportLimits" | "setupDeadlineMs" | "onConnection" | "beforeDispatch"> {
  readonly admission: HostAdmission;
  readonly coordination: () => HostCoordination | undefined;
  /** The host's own connection setup. It authenticates the original caller from the forwarded handshake. */
  readonly setup: ConnectionSetupAdapter;
  /** The unwrapped method table: a relayed request is always handled here and never forwarded again. */
  readonly handlers: JsonRpcHandlers;
  readonly admitting: () => boolean;
  /** Resolves once everything already committed for that connection has been sent. */
  readonly settle: (connectionId: string) => Promise<void>;
  readonly orderTimeoutMs: number;
  readonly attachAgent?: (context: WebSocketConnectionContext, agentKey: string, executionEpoch: string) => Promise<void>;
}

/**
 * Internal endpoint on which this host serves connections relayed by other members.
 *
 * Two independent facts are established before a relayed connection exists:
 * the sender is a current member of this namespace holding a valid credential
 * for this exact destination, and the original caller's own credential is
 * accepted by this host's authenticator. Neither replaces the other, and the
 * sender's claim about the caller is never read.
 */
export const createRelayListener = (options: RelayListenerOptions): { start(): Promise<AddressInfo>; stop(): Promise<void>; sender(connectionId: string): VerifiedHost | undefined } => {
  const senders = new Map<string, RelaySender>();
  interface PendingDelivery { readonly admit: () => boolean; finish(outcome: "delivered" | "refused" | "discarded"): void }
  const deliveries = new Map<string, Map<string, PendingDelivery[]>>();
  const prepare = options.setup.prepare.bind(options.setup);
  const locallyCurrent = ({ sender, coordination }: RelaySender): boolean =>
    options.admission.isCurrent() && options.admission.isCredentialCurrent?.(sender.hostId, sender.credentialId) === true
    && options.admitting() && options.coordination() === coordination;
  const currentMember = async (relay: RelaySender): Promise<boolean> => {
    const { sender, coordination } = relay;
    try {
      if (!locallyCurrent(relay)) return false;
      const current: unknown = await coordination.isCurrentMember(sender.hostId, sender.instanceId, sender.generation);
      return current === true && locallyCurrent(relay);
    } catch {
      return false;
    }
  };
  const requireCurrent = async (context: WebSocketConnectionContext): Promise<void> => {
    const relay = senders.get(context.connectionId);
    if (relay !== undefined && await currentMember(relay) && context.isSecurityCurrent?.() === true) return;
    senders.delete(context.connectionId);
    context.close();
    throw new RpcError(JsonRpcErrorCodes.InvalidRequest, "Relay unavailable");
  };
  const handlers: JsonRpcHandlers = {
    ...options.handlers,
    "x-ahp-host/sync": async (params, context) => {
      syncSchema.parse(params);
      await options.settle(context.connectionId);
      return { version: 1 };
    },
    "x-ahp-host/unsubscribe": async (params, context, invocation) => {
      const { channel } = unsubscribeSchema.parse(params);
      const unsubscribe = options.handlers.unsubscribe;
      if (unsubscribe === undefined) throw new RpcError(JsonRpcErrorCodes.MethodNotFound, "Method not found");
      await unsubscribe({ channel }, context, { ...invocation, kind: "notification" });
      return { version: 1 };
    },
    "x-ahp-host/delivery/admit": (params, context) => {
      const entries = deliveries.get(context.connectionId)?.get(deliveryKey(admitSchema.parse(params))) ?? [];
      // Identical unsequenced rows share one name: the owner stands behind that content while any of them is current.
      const current = entries.find((entry) => {
        try {
          return entry.admit();
        } catch {
          return false; // A failed guard refuses delivery.
        }
      });
      (current ?? entries[0])?.finish(current === undefined ? "refused" : "delivered");
      return { version: 1, admitted: current !== undefined };
    },
    "x-ahp-host/agents/attach": async (params, context) => {
      const parsed = attachSchema.parse(params);
      if (options.attachAgent === undefined) throw new RpcError(JsonRpcErrorCodes.MethodNotFound, "Method not found");
      try {
        await options.attachAgent(context, parsed.agentKey, parsed.executionEpoch);
      } catch {
        throw new RpcError(JsonRpcErrorCodes.InvalidRequest, "Agent presence unavailable");
      }
      return { version: 1 };
    },
  };
  const checkReply = (handler: JsonRpcHandler): JsonRpcHandler => async (params, context, invocation) => {
    try {
      const relay = senders.get(context.connectionId);
      if (!relay?.coordination.withSender) throw new RpcError(JsonRpcErrorCodes.InvalidRequest, "Relay unavailable");
      return await relay.coordination.withSender(relay.sender, () => context.isSecurityCurrent?.() === true && locallyCurrent(relay),
        () => Promise.resolve(handler(params, context, invocation)));
    } finally {
      // A request can outlive its sender's membership while its handler awaits.
      if (invocation.kind === "request") await requireCurrent(context);
    }
  };
  const server = createWebSocketServer({
    host: options.host, port: options.port, path: options.path, authentication: "required",
    ...(options.tls === undefined ? {} : { tls: options.tls }),
    transportLimits: options.transportLimits, setupDeadlineMs: options.setupDeadlineMs,
    admission: options.admitting,
    async beforeDispatch(dispatch) {
      await requireCurrent(dispatch.context);
      const preparation = options.beforeDispatch?.(dispatch);
      if (preparation !== undefined) {
        await preparation;
        await requireCurrent(dispatch.context);
      }
    },
    connectionSetup: {
      async prepare(input) {
        const proof = single(input.handshake.headers[HOST_PROOF_HEADER]);
        const forwarded = single(input.handshake.headers[HOST_FORWARDED_HEADER]);
        if (proof === undefined || forwarded === undefined || forwarded.length > HOST_FORWARDED_MAX_BYTES) return undefined;
        const sender = options.admission.verify(proof, { purpose: "relay", bind: bindDigest(forwarded), operation: "route" });
        const coordination = options.coordination();
        if (sender === undefined || coordination === undefined) return undefined;
        const relay = { sender, coordination };
        const cancelled = (): boolean => input.signal.aborted;
        if (!await currentMember(relay) || cancelled()) return undefined;
        const original = forwardedSchema.parse(parseUnknownJson(Buffer.from(forwarded, "base64url").toString("utf8")));
        const prepared = await prepare({ ...input, handshake: Object.freeze({ headers: Object.freeze(original.headers),
          ...(original.remoteAddress === undefined ? {} : { remoteAddress: original.remoteAddress }) }) });
        if (prepared === undefined) return undefined;
        const id = input.fence.connectionId;
        let released = false;
        const release = (): void => {
          if (released) return;
          released = true;
          input.signal.removeEventListener("abort", release);
          senders.delete(id);
          try {
            prepared.release();
          } catch {
            // A custom adapter's disposal failure cannot keep the relay alive.
          }
        };
        input.signal.addEventListener("abort", release, { once: true });
        let retained = false;
        try {
          if (cancelled() || !await currentMember(relay) || !prepared.isCurrent() || cancelled()) return undefined;
          senders.set(id, relay);
          const register = prepared.registerReply?.bind(prepared);
          const result = { snapshot: prepared.snapshot, release,
            ...(register && { async registerReply(method: string, params: unknown, encoded: string) {
              const pending = await register(method, params, encoded);
              if (pending && (!await currentMember(relay) || cancelled())) {
                await pending.settle();
                return undefined;
              }
              return pending;
            } }),
            isCurrent: () => prepared.isCurrent() && locallyCurrent(relay) && senders.get(id) === relay && !input.signal.aborted };
          retained = true;
          return result;
        } finally {
          if (!retained) release();
        }
      },
    },
    onConnection(context) {
      const pending = new Map<string, PendingDelivery[]>();
      let count = 0;
      deliveries.set(context.connectionId, pending);
      const send = context.send.bind(context);
      context.send = (message, admission, settled) => {
        // Every named notification is kept, guarded or not, so a missing entry means expired.
        const identity = deliveryIdentity(message);
        if (identity === undefined) return send(message, admission, settled);
        // Sequenced output keeps its producer waiting for the ingress outcome. Output named only by a
        // digest is settled when this host enqueues it, as before; its entry keeps the guard alone.
        const deferred = !("digest" in identity);
        if (!deferred) {
          if (!send(message, admission, settled)) return false;
        } else if (!send(message, admission)) {
          try {
            settled?.("refused");
          } catch { /* Settlement cannot change routing. */ }
          return false;
        }
        const key = deliveryKey(identity);
        // A sequence names one notification, so a repeat replaces it. Identical rows are kept side by side.
        if (deferred) for (const earlier of [...(pending.get(key) ?? [])]) earlier.finish("refused");
        if (count >= MAX_PENDING_DELIVERIES) pending.values().next().value?.[0]?.finish("refused");
        let finished = false;
        const timer = setTimeout(() => {
          entry.finish("refused");
        }, options.orderTimeoutMs);
        const entry: PendingDelivery = { admit: admission ?? ((): boolean => true), finish(outcome) {
          if (finished) return;
          finished = true;
          clearTimeout(timer);
          count -= 1;
          const rest = (pending.get(key) ?? []).filter((other) => other !== entry);
          if (rest.length === 0) pending.delete(key);
          else pending.set(key, rest);
          if (!deferred) return;
          try {
            settled?.(outcome);
          } catch { /* Settlement cannot change routing. */ }
        } };
        pending.set(key, [...(pending.get(key) ?? []), entry]);
        count += 1;
        return true;
      };
      context.onClose(() => {
        deliveries.delete(context.connectionId);
        for (const entries of [...pending.values()]) for (const entry of entries) entry.finish("discarded");
      });
      options.onConnection?.(context);
    },
    handlers: Object.fromEntries(Object.entries(handlers).map(([method, handler]) => [method, checkReply(handler)])),
  });
  return { start: () => server.start(), stop: () => server.stop(), sender: (connectionId) => senders.get(connectionId)?.sender };
};
