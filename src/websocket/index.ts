export {
  WEBSOCKET_CLOSE_GOING_AWAY,
  WEBSOCKET_CLOSE_UNSUPPORTED_DATA,
  WEBSOCKET_DEFAULT_PATH,
  WEBSOCKET_HEARTBEAT_INTERVAL_MS,
  WEBSOCKET_HTTP_UPGRADE_REQUIRED,
  WEBSOCKET_MAX_PAYLOAD_BYTES,
  WEBSOCKET_SHUTDOWN_TIMEOUT_MS,
} from "./constants";

export type {
  JsonRpcHandler,
  JsonRpcHandlers,
  JsonRpcInvocation,
  ReplySettlement,
  WebSocketConnectionContext,
  WebSocketDispatchContext,
  WebSocketServerHandle,
  WebSocketServerOptions,
  WebSocketTransportLimits,
} from "./types";

export { createAHPBinding, createAHPBinding as createAHPConnectionModule } from "./helpers/ahp";
export type { AHPBinding, AHPConnectionModuleOptions, AHPDiagnostic } from "./helpers/ahp";
export type { NativeSessionWrites } from "./helpers/ahp/types";
/**
 * @deprecated Import the composed host from `@host`. This compatibility
 * re-export is one-directional: `@host` consumes `@websocket/helpers/*` entry
 * points and never this barrel, so the resolved module graph stays acyclic.
 */
export { createAHPServer } from "@host";
export type { AHPServerAgentWorkOptions, AHPServerHandle, AHPServerOptions } from "@host";
export { createWebSocketServer } from "./helpers/server";
export type {
  AHPServerSecurityOptions, ConnectionFence, ConnectionSecuritySnapshot, ConnectionSetupAdapter,
  InitialAuthoritySource, InitialBindingScope, InitialScopeAuthority, NamespaceActivation, PreparedNamespaceAuthority, PreparedConnectionSetup, PreparedInitialScopes,
} from "./helpers/security/types";
