import type { AddressInfo } from "node:net";

import type { AuthenticatedPrincipal, ConnectionAuthenticator } from "@agents";
import type { JsonRpcMessage, JsonRpcParams } from "@jsonrpc";
import type { ConnectionSecuritySnapshot, ConnectionSetupAdapter } from "./helpers/security/types";

export type DeliverySettlement = "delivered" | "refused" | "discarded";

/** Per-connection surface handed to JSON-RPC method handlers. */
export interface WebSocketConnectionContext {
  /** Identifier for the connection, unique within the server. */
  readonly connectionId: string;
  /** Optional for legacy in-process fixtures; every transport-created context supplies it. */
  readonly connectionGeneration?: number;
  readonly security?: ConnectionSecuritySnapshot;
  /** Absent means no protected authority. Never invokes an asynchronous port. */
  isSecurityCurrent?(): boolean;
  /** Actual transport's callback-free local socket/lifetime fence. */
  isOpen?(): boolean;
  /**
   * Server-authenticated principal for the upgrade request.
   *
   * `undefined` when no authenticator is configured or the credential was not
   * accepted. Sensitive extensions must fail closed in that case; this value is
   * never derived from AHP `initialize.clientId`.
   */
  readonly principal?: AuthenticatedPrincipal;
  /**
   * Send a JSON-RPC message to this connection. A no-op once the connection
   * is no longer open.
   */
  /**
   * Enqueue a JSON-RPC message for this connection.
   * Returns whether the frame was accepted for delivery, which may include an
   * intermediate ordering queue. `settled` reports the terminal local enqueue,
   * refusal or discard exactly once; it does not report peer receipt.
   */
  send(message: JsonRpcMessage, admission?: () => boolean, settled?: (outcome: DeliverySettlement) => void): boolean;
  /** A configured distributed source holds a pending registration through final response enqueue. */
  sendReply?(message: JsonRpcMessage, method: string, params: unknown, admission?: () => boolean): Promise<boolean>;
  /** Registers a handler to run when the socket closes. */
  onClose(handler: () => void): void;
  /** Begins socket closure. Buffered text frames are still flushed by the socket. */
  close(): void;
}

/** Local outcome of one JSON-RPC invocation, after its reply is enqueued or skipped. */
export interface ReplySettlement {
  readonly outcome: "success" | "failure";
  /** True only when a JSON-RPC response frame was accepted by the open socket. */
  readonly responseSent: boolean;
}

/**
 * Per-invocation reply boundary.
 *
 * Listeners run after that invocation's response is enqueued, or after a
 * notification finishes with no response. This is not a shared socket slot.
 */
export interface JsonRpcInvocation {
  readonly kind: "request" | "notification";
  /** Actual transport supplies one final result veto, after setup callbacks; legacy fixtures may omit it. */
  guardReply?(admission: () => boolean): void;
  onReplySettled(listener: (settlement: ReplySettlement) => void): void;
}

/** Frame observed by an optional pre-dispatch guard. */
export interface WebSocketDispatchContext {
  readonly kind: "request" | "notification";
  readonly method: string;
  readonly params: JsonRpcParams;
  readonly context: WebSocketConnectionContext;
  readonly invocation: JsonRpcInvocation;
}

/**
 * Handles a single JSON-RPC method on a connection.
 *
 * Return value becomes the JSON-RPC `result` for a request. Throwing surfaces a
 * JSON-RPC error to the caller instead of a result.
 */
export type JsonRpcHandler = (
  params: JsonRpcParams,
  context: WebSocketConnectionContext,
  invocation: JsonRpcInvocation,
) => unknown;

/** JSON-RPC methods the server can dispatch, keyed by method name. */
export type JsonRpcHandlers = Readonly<Record<string, JsonRpcHandler>>;

/** A completion that may bypass a deferred request on the same socket. */
export interface DeferredRequestCompletionRule {
  readonly method: string;
  matches(params: JsonRpcParams, context: WebSocketConnectionContext): boolean;
}

export interface WebSocketTransportLimits {
  readonly maxConnections: number;
  readonly maxPendingSetups: number;
  readonly maxQueuedFrames: number;
  readonly maxQueuedInputBytes: number;
  readonly maxBufferedOutputBytes: number;
  readonly maxPendingDeferredRequests: number;
  /** Host-wide budget for retained native-view and ordering bytes. */
  readonly maxRetainedBytes: number;
}

/** Options for {@link createWebSocketServer}. */
export interface WebSocketServerOptions {
  /** Network interface to bind. */
  readonly host: string;
  /** TCP port to bind. Use `0` to request an ephemeral port. */
  readonly port: number;
  /** HTTP path the upgrade request must target. Defaults to `/`. */
  readonly path?: string;
  /** JSON-RPC methods to dispatch. Unknown methods answer `MethodNotFound`. */
  readonly handlers?: JsonRpcHandlers;
  /**
   * Optional server-side credential verification for the WebSocket upgrade.
   *
   * Runs once before the connection context is created. A resolved principal is
   * attached to the context; in optional mode an unresolved credential leaves it `undefined`.
   * A thrown authentication failure closes that socket without stopping the
   * server.
   */
  readonly authenticator?: ConnectionAuthenticator;
  readonly authentication?: "optional" | "required";
  readonly transportLimits?: Partial<WebSocketTransportLimits>;
  /** Mutually exclusive with authenticator. Reserves the actual fence before asynchronous setup. */
  readonly connectionSetup?: ConnectionSetupAdapter;
  readonly setupDeadlineMs?: number;
  /** Called once when a socket is accepted, before any frame is dispatched. */
  readonly onConnection?: (context: WebSocketConnectionContext) => void;
  /**
   * Optional guard invoked before method lookup. A thrown `RpcError` becomes
   * the request's error response. A throw on a notification skips the handler
   * and sends no response. Asynchronous guards settle before the handler runs.
   */
  readonly beforeDispatch?: (dispatch: WebSocketDispatchContext) => void | Promise<void>;
  /**
   * Opts selected request methods into deferred replies so matching completion
   * notifications can be processed on the same socket. All other methods retain
   * serialized frame handling.
   */
  readonly deferredRequestCompletionMethods?: ReadonlyMap<string, DeferredRequestCompletionRule>;
  /**
   * Upper bound on graceful shutdown before remaining clients and connections
   * are force-closed. Shutdown still waits for local release after a forced
   * close. Defaults to `WEBSOCKET_SHUTDOWN_TIMEOUT_MS`.
   */
  readonly shutdownTimeoutMs?: number;
  /** Serve the listener over TLS. Certificates and keys come from the application's secret provider. */
  readonly tls?: import("node:https").ServerOptions;
  /**
   * Answers ordinary HTTP requests on the listener, such as health probes.
   * Return `true` when the response was written. Unhandled requests keep the
   * upgrade-required reply. Never receives WebSocket upgrades.
   */
  readonly httpHandler?: (request: import("node:http").IncomingMessage, response: import("node:http").ServerResponse) => boolean;
  /**
   * Synchronous admission gate checked for every upgrade and again before a
   * connection attaches. `false` answers 503 so a standby or draining process
   * can stay observable without accepting protocol traffic.
   */
  readonly admission?: () => boolean;
}

/** Handle returned by {@link createWebSocketServer}. */
export interface WebSocketServerHandle {
  /**
   * Begin listening and resolve with the bound address. Concurrent calls share
   * a single bind. A start still in flight when {@link stop} runs rejects, and
   * a stopped server is terminal, so later calls reject.
   */
  start(): Promise<AddressInfo>;
  /**
   * Stop accepting new upgrades, close every client, and release HTTP
   * resources. Concurrent and repeated calls share one completion.
   *
   * The promise resolves only after local resources are released: no listener,
   * client, or heartbeat remains afterwards. Clients and open HTTP requests get
   * up to the configured deadline to close; once it elapses, remaining
   * resources are force-closed and shutdown still awaits local release. A slow
   * remote peer is not guaranteed to observe the close handshake. Rejects only
   * if a forced close throws.
   */
  stop(): Promise<void>;
}
