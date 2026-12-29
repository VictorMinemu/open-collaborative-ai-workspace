import type { ConnectionProviderId } from "@ocw/contracts";
import type { TenantCtx } from "@ocw/db";
import type { McpAuth, McpTarget } from "../mcp-client";

export type ProviderContext = TenantCtx;
export interface ProviderAccountRef {
  provider: ConnectionProviderId;
  accountId: string;
  toolkit: string;
  externalAccountId: string;
}

/** A service of the provider's own catalogue that a person can sign in to now. */
export interface ProviderToolkit {
  slug: string;
  name: string;
}

export type ProviderStatus = "active" | "pending" | "needs_sign_in" | "gone";
export type ProviderErrorCode =
  | "invalid_key"
  | "forbidden"
  | "rate_limited"
  | "plan_limit"
  | "unreachable"
  | "bad_response"
  | "not_found";

export class ConnectionProviderError extends Error {
  constructor(
    readonly code: ProviderErrorCode,
    host?: string,
    readonly retryAfterSeconds?: number,
  ) {
    super(host ? `${code} (${host})` : code);
    this.name = "ConnectionProviderError";
  }
}

export interface ConnectionProvider {
  readonly id: ConnectionProviderId;
  testKey(value: string): Promise<void>;
  /** Every service that can be connected, most used first. Read from the provider, never from a list of ours. */
  toolkits(ctx: ProviderContext): Promise<ProviderToolkit[]>;
  connectLink(
    ctx: ProviderContext,
    input: { accountId: string; toolkit: string; callbackUrl: string },
  ): Promise<{ authorizeUrl: string; externalAccountId: string; expiresAt: Date }>;
  status(ctx: ProviderContext, input: Omit<ProviderAccountRef, "provider">): Promise<ProviderStatus>;
  mcpEndpoint(
    ctx: ProviderContext,
    ref: ProviderAccountRef,
    options?: { refresh?: boolean },
  ): Promise<{ target: McpTarget; auth: McpAuth }>;
  revoke(ctx: ProviderContext, ref: ProviderAccountRef): Promise<void>;
}
