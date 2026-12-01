import type { TrustedHandshakeContext } from "@agents/types";
import type { ResourceRef, ResourceResolution, ScopedPolicyBinding, SecurityComposition, TrustedRequestContext } from "@authorization/types";

export interface ConnectionFence {
  readonly connectionId: string;
  readonly connectionGeneration: number;
}
export interface InitialBindingScope {
  readonly scope: ResourceRef;
  readonly grantRevision: number;
}
export interface PreparedInitialScopes {
  /** Hosted claim/renew require a native signal or synchronous invalidation of the host's canonical work registry on any withdrawal. */
  readonly signal?: AbortSignal;
  readonly invalidation?: "registry";
  readonly scopes: readonly InitialBindingScope[];
  /** Explicit host-wide activity-cursor disclosure permission, default false. Guard/expiry cover it too. */
  readonly allowGlobalSequence?: boolean;
  readonly validUntil: number;
  isCurrent(): boolean;
  release(): void;
}
export interface InitialAuthoritySource {
  prepare(input: { readonly context: TrustedRequestContext; readonly fence: ConnectionFence; readonly signal: AbortSignal }): Promise<PreparedInitialScopes>;
  /** Required on distributed hosts. Prepare without changing the live evaluator until install() is called. */
  prepareNamespace?(basis: NamespaceActivation, signal: AbortSignal): Promise<PreparedNamespaceAuthority | undefined>;
}
export interface NamespaceActivation {
  readonly namespaceId: string;
  readonly namespaceRevision: number;
  readonly hostId: string;
  readonly instanceId: string;
  readonly generation: string;
}
export interface PreparedNamespaceAuthority {
  readonly activation: NamespaceActivation;
  readonly sourceRevision: string;
  /** Atomically withdraw stale canonical rights and install the prepared basis. */
  install(): boolean;
  /** Consult the authoritative source for this exact operation under the installed basis. */
  confirm(context: TrustedRequestContext, method: string, params: unknown): Promise<boolean>;
  /** Only a fixed application source with no mutable grants can omit registration. */
  readonly immutableSource?: true;
  /** Mutable local disclosure sources register exact reply bytes before enqueue. */
  registerReply?(context: TrustedRequestContext, method: string, params: unknown, encoded: string): Promise<PendingFrame | undefined>;
}
export interface PendingFrame {
  enqueue(write: (encoded: string) => boolean): boolean;
  settle(): Promise<void>;
}
export interface InitialScopeAuthority {
  readonly scope: ResourceRef;
  readonly grantRevision: number;
  readonly resolution: ResourceResolution;
  readonly bindings: readonly ScopedPolicyBinding[];
}
export interface ConnectionSecuritySnapshot {
  readonly context: TrustedRequestContext;
  readonly fence: ConnectionFence;
  readonly scopes: readonly InitialScopeAuthority[];
  readonly allowGlobalSequence: boolean;
  readonly validUntil: number;
}
export interface AHPServerSecurityOptions {
  readonly composition: SecurityComposition;
  readonly initialAuthority: InitialAuthoritySource;
  readonly setupDeadlineMs?: number;
  readonly maxInitialScopes?: number;
  readonly maxInitialBindings?: number;
  readonly maxInitialSubscriptions?: number;
  readonly now?: () => number;
  readonly workDomainId?: string;
}
export interface PreparedConnectionSetup {
  readonly snapshot: ConnectionSecuritySnapshot;
  isCurrent(): boolean;
  release(): void;
  registerReply?(method: string, params: unknown, encoded: string): Promise<PendingFrame | undefined>;
}
export interface ConnectionSetupAdapter {
  prepare(input: {
    readonly handshake: TrustedHandshakeContext;
    readonly fence: ConnectionFence;
    readonly authRevision: string;
    readonly signal: AbortSignal;
  }): Promise<PreparedConnectionSetup | undefined>;
}
export interface ConnectionAttachment {
  readonly fence: ConnectionFence;
  readonly setup?: PreparedConnectionSetup;
}
