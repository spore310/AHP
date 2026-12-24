import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import type WebSocket from "ws";

import {
  isRpcError,
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  JSONRPC_PUBLIC_ERROR_CODES,
  JSONRPC_VERSION,
  jsonRpcMessageSchema,
  jsonRpcParamsSchema,
  parseUnknownJson,
  type JsonRpcErrorResponse,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcParams,
  type JsonRpcRequest,
  type JsonRpcRequestId,
  type JsonRpcResponseId,
  type JsonRpcResultResponse,
} from "@jsonrpc";

import { DEFAULT_WEBSOCKET_TRANSPORT_LIMITS, WEBSOCKET_CLOSE_UNSUPPORTED_DATA } from "../constants";
import type { AuthenticatedPrincipal } from "@agents";
import type { ConnectionAttachment } from "./security/types";
import { canBufferFrame, createCapacity } from "./capacity";
import type {
  JsonRpcHandler,
  JsonRpcHandlers,
  JsonRpcInvocation,
  ReplySettlement,
  WebSocketConnectionContext,
  WebSocketServerOptions,
  WebSocketTransportLimits,
} from "../types";

interface Invocation extends JsonRpcInvocation {
  settle(settlement: ReplySettlement): void;
  admitReply(): boolean;
}

const resultResponse = (id: JsonRpcRequestId, result: unknown): JsonRpcResultResponse => ({
  jsonrpc: JSONRPC_VERSION,
  id,
  result: result === undefined ? null : result,
});

const errorResponse = (
  id: JsonRpcResponseId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse => ({
  jsonrpc: JSONRPC_VERSION,
  id,
  error: data === undefined ? { code, message } : { code, message, data },
});

// Only own, callable handler properties are dispatchable. A plain object also
// exposes inherited members (`toString`, `constructor`, ...), which must not be
// reachable as methods. Lifecycle names are never wire methods.
const lookupHandler = (
  handlers: JsonRpcHandlers,
  method: string,
): JsonRpcHandler | undefined => {
  if (method.startsWith("__") || method === "dispose" || !Object.hasOwn(handlers, method)) {
    return undefined;
  }
  const handler = handlers[method];
  return typeof handler === "function" ? handler : undefined;
};

const frameToText = (data: WebSocket.RawData): string => {
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
};

const frameByteLength = (data: WebSocket.RawData): number => Array.isArray(data)
  ? data.reduce((bytes, part) => bytes + part.byteLength, 0)
  : data.byteLength;

// Recover a request id from an otherwise invalid message so the error response
// can be correlated, per JSON-RPC 2.0. Falls back to null when unusable.
const extractRequestId = (value: unknown): JsonRpcRequestId | null => {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  if (!("id" in value)) {
    return null;
  }
  const { id } = value;
  if (typeof id === "string") {
    return id;
  }
  if (typeof id === "number" && Number.isInteger(id)) {
    return id;
  }
  return null;
};

const createInvocation = (kind: JsonRpcInvocation["kind"]): Invocation => {
  const listeners = new Set<(settlement: ReplySettlement) => void>();
  let settled = false;
  let replyGuard: (() => boolean) | undefined;

  return {
    kind,
    guardReply: (admission) => {
      if (kind !== "request" || settled || replyGuard !== undefined || typeof admission !== "function") throw new Error("Reply guard unavailable");
      replyGuard = admission;
    },
    admitReply: () => {
      try {
        const allowed: unknown = replyGuard?.() ?? (replyGuard === undefined);
        if (allowed !== true) void Promise.resolve(allowed).catch(() => undefined);
        return !settled && allowed === true;
      } catch {
        return false;
      }
    },
    onReplySettled: (listener: (settlement: ReplySettlement) => void): void => {
      listeners.add(listener);
    },
    settle: (settlement: ReplySettlement): void => {
      if (settled) {
        return;
      }
      settled = true;
      for (const listener of [...listeners]) {
        try {
          listener(settlement);
        } catch {
          // One listener cannot block the others or the socket loop.
        }
      }
    },
  };
};

const mappedError = (
  id: JsonRpcResponseId,
  cause: unknown,
): JsonRpcErrorResponse => {
  if (cause instanceof ZodError) {
    return errorResponse(id, JSONRPC_INVALID_PARAMS, "Invalid params");
  }
  if (isRpcError(cause) && JSONRPC_PUBLIC_ERROR_CODES.has(cause.code)) {
    return errorResponse(id, cause.code, cause.message, cause.data);
  }
  return errorResponse(id, JSONRPC_INTERNAL_ERROR, "Internal error");
};

const handleRequest = async (
  request: JsonRpcRequest,
  context: WebSocketConnectionContext,
  handlers: JsonRpcHandlers,
  beforeDispatch: WebSocketServerOptions["beforeDispatch"],
): Promise<void> => {
  const invocation = createInvocation("request");
  const reply = (message: JsonRpcMessage, admission?: () => boolean) => context.sendReply
    ? context.sendReply(message, request.method, request.params, admission).catch(() => {
        context.close();
        return false;
      })
    : context.send(message, admission);
  try {
    const preparation = beforeDispatch?.({
      kind: "request",
      method: request.method,
      params: request.params,
      context,
      invocation,
    });
    if (preparation !== undefined) {
      await preparation;
      if (context.isOpen?.() === false) throw new Error("Connection closed during dispatch preparation.");
    }
  } catch (cause) {
    const responseSent = await reply(mappedError(request.id, cause));
    invocation.settle({ outcome: "failure", responseSent });
    return;
  }

  const handler = lookupHandler(handlers, request.method);
  if (handler === undefined) {
    const responseSent = await reply(errorResponse(
      request.id,
      JSONRPC_METHOD_NOT_FOUND,
      `Method not found: ${request.method}`,
    ));
    invocation.settle({ outcome: "failure", responseSent });
    return;
  }

  try {
    const result = await handler(request.params, context, invocation);
    let admitted = true;
    const denied = () => !admitted;
    const responseSent = await reply(resultResponse(request.id, result), () => {
      admitted = invocation.admitReply();
      return admitted;
    });
    if (denied()) {
      const errorSent = await reply(errorResponse(request.id, JSONRPC_INVALID_PARAMS, "Protected reply unavailable"));
      invocation.settle({ outcome: "failure", responseSent: errorSent });
    } else invocation.settle({ outcome: "success", responseSent });
  } catch (cause) {
    const responseSent = await reply(mappedError(request.id, cause));
    invocation.settle({ outcome: "failure", responseSent });
  }
};

const handleNotification = async (
  notification: JsonRpcNotification,
  context: WebSocketConnectionContext,
  handlers: JsonRpcHandlers,
  beforeDispatch: WebSocketServerOptions["beforeDispatch"],
): Promise<void> => {
  const invocation = createInvocation("notification");
  try {
    const preparation = beforeDispatch?.({
      kind: "notification",
      method: notification.method,
      params: notification.params,
      context,
      invocation,
    });
    if (preparation !== undefined) {
      await preparation;
      if (context.isOpen?.() === false) throw new Error("Connection closed during dispatch preparation.");
    }
  } catch {
    invocation.settle({ outcome: "failure", responseSent: false });
    return;
  }

  const handler = lookupHandler(handlers, notification.method);
  if (handler === undefined) {
    invocation.settle({ outcome: "success", responseSent: false });
    return;
  }

  try {
    await handler(notification.params, context, invocation);
    invocation.settle({ outcome: "success", responseSent: false });
  } catch {
    // Notifications have no reply channel; failures are intentionally dropped.
    invocation.settle({ outcome: "failure", responseSent: false });
  }
};

const frameMethod = (text: string): {
  readonly method: string;
  readonly kind: "request" | "notification";
  readonly params: JsonRpcParams;
} | undefined => {
  try {
    const value = parseUnknownJson(text);
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const frame = value as Record<string, unknown>;
    if (typeof frame.method !== "string") return undefined;
    const parsedParams = jsonRpcParamsSchema.safeParse(frame.params);
    if (!parsedParams.success) return undefined;
    return {
      method: frame.method,
      kind: Object.hasOwn(frame, "id") ? "request" : "notification",
      params: parsedParams.data,
    };
  } catch {
    return undefined;
  }
};

const handleFrame = async (
  text: string,
  context: WebSocketConnectionContext,
  handlers: JsonRpcHandlers,
  beforeDispatch: WebSocketServerOptions["beforeDispatch"],
  deferredRequests: ReadonlySet<string>,
  onDeferredRequest: (method: string, start: () => Promise<void>) => boolean,
): Promise<void> => {
  let decoded: unknown;
  try {
    decoded = parseUnknownJson(text);
  } catch {
    context.send(errorResponse(null, JSONRPC_PARSE_ERROR, "Parse error"));
    return;
  }

  const { data: message } = jsonRpcMessageSchema.safeParse(decoded);
  if (!message) {
    context.send(errorResponse(extractRequestId(decoded), JSONRPC_INVALID_REQUEST, "Invalid Request"));
    return;
  }

  if ("method" in message) {
    if ("id" in message) {
      if (deferredRequests.has(message.method)) {
        const admitted = onDeferredRequest(message.method, () => handleRequest(message, context, handlers, beforeDispatch));
        if (!admitted) {
          context.send(errorResponse(message.id, JSONRPC_INVALID_REQUEST, "Request capacity unavailable"));
        }
        return;
      }
      await handleRequest(message, context, handlers, beforeDispatch);
    } else {
      await handleNotification(message, context, handlers, beforeDispatch);
    }
  }

  // Responses are not expected from a client on this transport; drop them.
};

/**
 * Wire JSON-RPC handling onto an accepted socket.
 *
 * Text frames are parsed and dispatched one at a time so a fatal reply can
 * settle before the next frame on this socket runs. Binary frames close the
 * connection. Attaches an `error` listener so socket failures surface as a
 * close rather than an unhandled event.
 */
export const attachConnection = (
  socket: WebSocket,
  handlers: JsonRpcHandlers,
  beforeDispatch?: WebSocketServerOptions["beforeDispatch"],
  deferredRequestCompletionMethods: ReadonlyMap<string, import("../types").DeferredRequestCompletionRule> = new Map(),
  principal?: AuthenticatedPrincipal,
  attachment?: ConnectionAttachment,
  capacity?: {
    readonly limits: WebSocketTransportLimits;
    readonly reserveDeferred?: () => (() => void) | undefined;
  },
): WebSocketConnectionContext => {
  const limits = capacity?.limits ?? DEFAULT_WEBSOCKET_TRANSPORT_LIMITS;
  const reserveDeferred = capacity?.reserveDeferred ?? createCapacity(limits.maxPendingDeferredRequests);
  const closeHandlers = new Set<() => void>();
  let closed = false;
  let processingFrame = false;
  const deferredRequests = new Set(deferredRequestCompletionMethods.keys());
  const pendingDeferredRequests = new Map<Promise<void>, string>();
  const queuedFrames: { readonly text: string; readonly bytes: number }[] = [];
  let queuedBytes = 0;

  const setup = attachment?.setup;
  const isCurrent = setup?.isCurrent.bind(setup);
  const socketOpen = () => !closed && socket.readyState === socket.OPEN;
  const register = setup?.registerReply?.bind(setup);
  const sendEncoded = (encoded: string, admission?: () => boolean): boolean => {
    if (setup !== undefined) {
      let current = false;
      try {
        current = isCurrent?.() === true;
      } catch {
        // A failed synchronous guard cannot authorize output.
      }
      if (!current) {
        try {
          socket.close();
        } catch {
          // The close/error path still owns local cleanup.
        }
        return false;
      }
    }
    if (admission !== undefined) {
      try {
        const allowed: unknown = admission();
        if (allowed !== true) {
          void Promise.resolve(allowed).catch(() => undefined);
          return false;
        }
      } catch {
        return false;
      }
    }
    if (!socketOpen() || typeof encoded !== "string") return false;
    if (!canBufferFrame(socket.bufferedAmount, Buffer.byteLength(encoded), limits.maxBufferedOutputBytes)) {
      terminateForCapacity();
      return false;
    }
    // No await between the final currentness check and local enqueue.
    try {
      socket.send(encoded);
      return true;
    } catch {
      return false;
    }
  };
  const context: WebSocketConnectionContext = {
    connectionId: attachment?.fence.connectionId ?? randomUUID(),
    connectionGeneration: attachment?.fence.connectionGeneration ?? 1,
    ...(setup === undefined ? {} : { security: setup.snapshot }),
    isOpen: socketOpen,
    isSecurityCurrent: (): boolean => {
      try {
        const live: unknown = isCurrent?.();
        return live === true && !closed && socket.readyState === socket.OPEN;
      } catch {
        return false;
      }
    },
    ...(principal !== undefined ? { principal } : {}),
    send: (message, admission, settled) => {
      let sent = false;
      try {
        if (socketOpen()) sent = sendEncoded(JSON.stringify(message), admission);
      } catch { /* Failed encoding or enqueue is a refusal. */ }
      try {
        settled?.(sent ? "delivered" : "refused");
      } catch { /* Settlement cannot change the send outcome. */ }
      return sent;
    },
    ...(register && { async sendReply(message: JsonRpcMessage, method: string, params: unknown, admission?: () => boolean) {
      if (!socketOpen()) return false;
      const encoded = JSON.stringify(message);
      if (!canBufferFrame(socket.bufferedAmount, Buffer.byteLength(encoded), limits.maxBufferedOutputBytes)) {
        terminateForCapacity();
        return false;
      }
      const pending = await register(method, params, encoded);
      if (!pending) {
        context.close();
        return false;
      }
      let attempted = false;
      try {
        return pending.enqueue((frame) => {
          if (attempted || frame !== encoded) return false;
          attempted = true;
          return sendEncoded(encoded, admission);
        });
      } finally {
        // A lost settlement reply leaves durable cleanup to the application. Never send the frame again.
        await pending.settle().catch(() => {
          context.close();
        });
      }
    } }),
    onClose: (handler: () => void): void => {
      if (closed) {
        try {
          handler();
        } catch {
          // Intentionally isolated; close cleanup must never throw.
        }
        return;
      }
      closeHandlers.add(handler);
    },
    close: (): void => {
      try {
        socket.close();
      } catch {
        // Best effort only. The close event still runs local cleanup.
      }
    },
  };

  const runCloseHandlers = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    queuedFrames.length = 0;
    queuedBytes = 0;
    pendingDeferredRequests.clear();
    for (const handler of [...closeHandlers]) {
      try {
        handler();
      } catch {
        // Intentionally isolated; close cleanup must never throw.
      }
    }
    closeHandlers.clear();
  };

  const terminateForCapacity = (): void => {
    socket.terminate();
    runCloseHandlers();
  };

  const dispatchDeferred = (method: string, start: () => Promise<void>): boolean => {
    const release = reserveDeferred();
    if (release === undefined) return false;
    const request = start();
    if (!closed) pendingDeferredRequests.set(request, method);
    const settle = (): void => {
      release();
      pendingDeferredRequests.delete(request);
      pumpFrames();
    };
    void request.then(settle, settle);
    return true;
  };

  const pumpFrames = (): void => {
    if (!socketOpen() || processingFrame || queuedFrames.length === 0) return;
    let nextIndex = 0;
    if (pendingDeferredRequests.size > 0) {
      const head = frameMethod(queuedFrames[0]?.text ?? "");
      const headIsDeferredRequest = head?.kind === "request" && deferredRequests.has(head.method);
      if (!headIsDeferredRequest) {
        nextIndex = queuedFrames.findIndex(({ text }) => {
          const frame = frameMethod(text);
          return frame?.kind === "notification" && [...pendingDeferredRequests.values()].some((requestMethod) => {
            const rule = deferredRequestCompletionMethods.get(requestMethod);
            if (rule === undefined || rule.method !== frame.method) return false;
            try {
              return rule.matches(frame.params, context);
            } catch {
              // A broken application matcher must not escape the socket loop
              // or grant permission to bypass ordered frames.
              return false;
            }
          });
        });
        if (nextIndex < 0) return;
      }
    }
    const [frame] = queuedFrames.splice(nextIndex, 1);
    if (frame === undefined) return;
    queuedBytes -= frame.bytes;
    processingFrame = true;
    void handleFrame(frame.text, context, handlers, beforeDispatch, deferredRequests, dispatchDeferred).then(() => {
      processingFrame = false;
      pumpFrames();
    }, () => {
      processingFrame = false;
      pumpFrames();
    });
  };

  socket.on("message", (data, isBinary) => {
    if (!socketOpen()) return;
    if (isBinary) {
      socket.close(WEBSOCKET_CLOSE_UNSUPPORTED_DATA, "Binary frames are not supported");
      return;
    }
    const bytes = frameByteLength(data);
    if (queuedFrames.length >= limits.maxQueuedFrames || bytes > limits.maxQueuedInputBytes - queuedBytes) {
      terminateForCapacity();
      return;
    }
    queuedFrames.push({ text: frameToText(data), bytes });
    queuedBytes += bytes;
    pumpFrames();
  });

  socket.on("close", () => {
    runCloseHandlers();
  });

  socket.on("error", () => {
    // Socket errors are followed by a close event; no additional handling.
  });

  return context;
};
