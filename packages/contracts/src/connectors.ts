import { z } from "zod";
import { ConnectorApprovalSetting } from "./approval-consent";
import { Id, IsoDateTime } from "./common";

/** An MCP server's immutable OpenClaw name: `m` + 8 hex characters (`apps/api/src/modules/mcp/names.ts`). */
export const ConnectorSafeName = z.string().regex(/^m[0-9a-f]{8}$/, "invalid connector name");
export type ConnectorSafeName = z.infer<typeof ConnectorSafeName>;

/** The catalog can also hold API definitions. Only remote MCP transports have a wire protocol. */
export const CONNECTOR_TRANSPORTS = ["streamable-http", "sse", "sandboxed-stdio", "http-api"] as const;
export const ConnectorTransport = z.enum(CONNECTOR_TRANSPORTS);
export type ConnectorTransport = z.infer<typeof ConnectorTransport>;
export const isApiConnector = (value: unknown): value is "http-api" => value === "http-api";
export const isSandboxedStdio = (value: unknown): value is "sandboxed-stdio" => value === "sandboxed-stdio";
export const isRemoteMcp = (value: unknown): value is "sse" | "streamable-http" =>
  value === "streamable-http" || value === "sse";
export const isStreamableMcp = (v: unknown): v is "streamable-http" => v === "streamable-http";
export const isSseMcp = (v: unknown): v is "sse" => v === "sse";
export const mcpWireTransport = (value: unknown) => (isRemoteMcp(value) ? value : null);

/**
 * Per-member connectors (Phase 07.4, D-01 … D-03; CONN-01 … CONN-03). A connector is an admin-registered MCP server
 * (`mcp.ts`) whose credential is either the organization's (`org_secret`, Phase 3.1) or each member's own account
 * (`per_member_oauth`, `per_member_secret`). Members connect in Settings; the API keeps every member credential sealed
 * per member and calls the server itself through the connector proxy, so a token never reaches the cell, the model,
 * a log or an audit row (principles 6, 8, 9).
 *
 * Phase 07.14 (D-01) adds two organization modes: `org_oauth` (an admin signs in once for the whole organization) and
 * `org_client_credentials` (an OAuth client ID and secret, no browser). Both are proxied by the API like the member
 * modes, and their token is sealed for the organization, never for a member; it never reaches the cell either.
 *
 * Secret material is WRITE-ONLY: request schemas take it (`ConnectorOAuthClientInput.clientSecret`,
 * `ConnectSecretRequest.value`, `ClientCredentialsInput.clientSecret`), response schemas only say whether one is
 * stored (`hasSecret`).
 */

/** The three 07.4 values first, unchanged; the two 07.14 organization modes after them. */
export const ConnectorAuthMode = z.enum([
  "org_secret",
  "per_member_oauth",
  "per_member_secret",
  "org_oauth",
  "org_client_credentials",
  "inventory_public",
  "provider_hosted",
]);
export type ConnectorAuthMode = z.infer<typeof ConnectorAuthMode>;

// ---------------------------------------------------------------- mode predicates (07.14 D-16)
//
// Every mode question in the code base is answered by one of these predicates (or its mode list, for SQL `inArray`).
// This file is the only place a literal comparison against the organization-headers mode is allowed (Semgrep
// `ocw.raw-auth-mode`, 07.14-13): a new mode then cannot be silently read as a member's account or rendered in the cell.

/** The organization's headers are rendered in the OpenClaw cell (`org_secret` only). No other mode's credential ever is. */
export function rendersInCell(mode: ConnectorAuthMode): boolean {
  return mode === "org_secret";
}

/** An operator-pinned, credential-free read adapter, always through the API. */
export function isInventoryMode(mode: ConnectorAuthMode): boolean {
  return mode === "inventory_public";
}

/** The API calls the server itself through the connector proxy, with the mode's credential if required. */
export function usesConnectorProxy(mode: ConnectorAuthMode): boolean {
  return !rendersInCell(mode);
}

/** Each member connects their own account (`per_member_oauth`, `per_member_secret`): member lists, shares, audience rule. */
export function isPerMemberMode(mode: ConnectorAuthMode): boolean {
  return mode === "per_member_oauth" || mode === "per_member_secret";
}

/** One shared account sealed for the organization (`org_oauth`, `org_client_credentials`), used by every member's bots. */
export function isOrgCredentialMode(mode: ConnectorAuthMode): boolean {
  return mode === "org_oauth" || mode === "org_client_credentials";
}

/** A browser OAuth sign-in (authorization code + PKCE) obtains the token (`per_member_oauth`, `org_oauth`). */
export function usesOAuthSignIn(mode: ConnectorAuthMode): boolean {
  return mode === "per_member_oauth" || mode === "org_oauth";
}

function modesWhere(pred: (mode: ConnectorAuthMode) => boolean): readonly ConnectorAuthMode[] {
  return Object.freeze(ConnectorAuthMode.options.filter(pred));
}

/** The predicates as mode lists, in `ConnectorAuthMode` order, for SQL (`inArray(mcpServers.authMode, LIST)`). */
export function isProviderHostedMode(mode: ConnectorAuthMode): boolean {
  return mode === "provider_hosted";
}
export const PROVIDER_HOSTED_MODES = modesWhere(isProviderHostedMode);
export const CELL_MODES: readonly ConnectorAuthMode[] = modesWhere(rendersInCell);
export const CONNECTOR_PROXY_MODES: readonly ConnectorAuthMode[] = modesWhere(usesConnectorProxy);
export const PER_MEMBER_MODES: readonly ConnectorAuthMode[] = modesWhere(isPerMemberMode);
export const ORG_CREDENTIAL_MODES: readonly ConnectorAuthMode[] = modesWhere(isOrgCredentialMode);
export const OAUTH_SIGN_IN_MODES: readonly ConnectorAuthMode[] = modesWhere(usesOAuthSignIn);

/** Whether members can start an OAuth connection: `needs_client` = no usable client registration for the issuer. */
export const ConnectorOAuthStatus = z.enum(["ready", "needs_client", "https_required", "error"]);
export type ConnectorOAuthStatus = z.infer<typeof ConnectorOAuthStatus>;

/** A member's connection to one per-member connector (no row = `not_connected`). */
export const ConnectionStatus = z.enum(["not_connected", "connected", "needs_reconnect"]);
export type ConnectionStatus = z.infer<typeof ConnectionStatus>;

/** Why a connect flow or a connection failed (the `?error=` of the callback redirect, the 409 of a member route). */
export const ConnectorErrorCode = z.enum([
  "https_required",
  "discovery_failed",
  "pkce_unsupported",
  "needs_client",
  "egress_refused",
  "flow_expired",
  "session_mismatch",
  "access_denied",
  "issuer_mismatch",
  "token_exchange_failed",
  "not_connected",
  "needs_reconnect",
]);
export type ConnectorErrorCode = z.infer<typeof ConnectorErrorCode>;

// ---------------------------------------------------------------- sign-in diagnosis (07.14 D-10, D-15)

/**
 * Why an organization sign-in, a client-credentials grant or a Test sign-in failed: the D-10 closed set, in diagnosis
 * order (the first failed step wins). Never provider text. Stored as `mcp_servers.auth_failure`. A separate field from
 * `ConnectorErrorCode`, which the member flows keep unchanged.
 */
export const ConnectorAuthFailure = z.enum([
  "https_required",
  "discovery_failed",
  "issuer_mismatch",
  "token_endpoint_untrusted",
  "pkce_unsupported",
  "client_registration_unavailable",
  "scope_rejected",
  "token_exchange_failed",
]);
export type ConnectorAuthFailure = z.infer<typeof ConnectorAuthFailure>;

/** One fix line per failure (07.14 PD-12, final copy); `{server}` is the server's name (`authFailureFix`). */
export const AUTH_FAILURE_FIX: Readonly<Record<ConnectorAuthFailure, string>> = Object.freeze({
  https_required:
    "Sign-in needs this workspace's public HTTPS address in OCW_PUBLIC_API_URL. Run pnpm ocw enable proxy on the server (or set the URL), then reload this page.",
  discovery_failed:
    "Tandem could not verify the sign-in information for {server}. Check the full MCP URL, including the path, and try again.",
  issuer_mismatch:
    "{server}'s sign-in server names a different issuer than its address. The provider has to fix its metadata; until then, use Organization headers.",
  token_endpoint_untrusted:
    "The sign-in endpoints must use HTTPS (or this MCP server's own address). Check the Token URL, or ask the provider for an HTTPS endpoint.",
  pkce_unsupported:
    "{server}'s sign-in doesn't offer PKCE (S256), which Tandem requires. Use Client credentials or Organization headers.",
  client_registration_unavailable:
    "{server} doesn't let Tandem register itself. Create an OAuth app at the provider with the redirect URI below, then enter its client ID and secret under Pre-registered client.",
  scope_rejected:
    "The provider refused the requested scopes. Clear Scopes to use the server's own, or enter scopes it accepts.",
  token_exchange_failed:
    "The provider didn't finish the sign-in. Check the client ID and secret, then try again.",
});

/** The fix line for `code` with the server's name in place (inserted literally, never as a replacement pattern). */
export function authFailureFix(code: ConnectorAuthFailure, serverName: string): string {
  return AUTH_FAILURE_FIX[code].split("{server}").join(serverName);
}

/** The `?error=` of an organization sign-in redirect to `/settings/mcp-servers` (07.14 PD-06). */
export const OrgSignInError = z.union([
  ConnectorAuthFailure,
  z.enum(["access_denied", "flow_expired", "session_mismatch"]),
]);
export type OrgSignInError = z.infer<typeof OrgSignInError>;

// ---------------------------------------------------------------- OAuth client registration

/** The instance's OAuth URLs, derived from `OCW_PUBLIC_API_URL` (`connectorOAuthUrls`). */
export const ConnectorOAuthUrls = z.object({
  redirectUri: z.string(),
  /** The client ID metadata document (CIMD); only an https instance can serve one. */
  clientMetadataUrl: z.string().nullable(),
  /** Redirect URIs must be https or loopback (MCP authorization spec): a plain-http LAN install cannot offer OAuth. */
  oauthAvailable: z.boolean(),
});
export type ConnectorOAuthUrls = z.infer<typeof ConnectorOAuthUrls>;

export const CONNECTOR_OAUTH_CALLBACK_PATH = "/api/v1/connectors/oauth/callback";
export const CONNECTOR_OAUTH_CLIENT_METADATA_PATH = "/api/v1/connectors/oauth/client-metadata.json";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The callback and client-metadata URLs under the public API URL (a trailing slash or a path prefix is kept, a query
 * or fragment dropped). `oauthAvailable` = https, or http to a loopback host; anything else (no URL, another scheme,
 * http on a LAN name) offers no OAuth. Pure: the API, the web and the tests share it.
 */
export function connectorOAuthUrls(publicApiUrl: string): ConnectorOAuthUrls {
  let url: URL;
  try {
    url = new URL(publicApiUrl);
  } catch {
    return { redirectUri: "", clientMetadataUrl: null, oauthAvailable: false };
  }
  const https = url.protocol === "https:";
  if (!https && url.protocol !== "http:") {
    return { redirectUri: "", clientMetadataUrl: null, oauthAvailable: false };
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  return {
    redirectUri: `${base}${CONNECTOR_OAUTH_CALLBACK_PATH}`,
    clientMetadataUrl: https ? `${base}${CONNECTOR_OAUTH_CLIENT_METADATA_PATH}` : null,
    oauthAvailable: https || LOOPBACK_HOSTS.has(url.hostname),
  };
}

/** An admin's pre-registered client for one authorization server (keyed by its `issuer`). Request only. */
export const ConnectorOAuthClientInput = z.object({
  issuer: z.url().max(2000),
  clientId: z.string().trim().min(1).max(256),
  /** Write-only: sealed by the API, never returned. Omit for a public client. */
  clientSecret: z.string().min(1).max(4096).optional(),
});
export type ConnectorOAuthClientInput = z.infer<typeof ConnectorOAuthClientInput>;

/** How the client was obtained: entered by an admin, our client ID metadata document, or dynamic registration. */
export const ConnectorOAuthClientMethod = z.enum(["pre_registered", "cimd", "dcr"]);
export type ConnectorOAuthClientMethod = z.infer<typeof ConnectorOAuthClientMethod>;

export const ConnectorOAuthClientView = z.object({
  issuer: z.string(),
  clientId: z.string(),
  hasSecret: z.boolean(),
  method: ConnectorOAuthClientMethod,
});
export type ConnectorOAuthClientView = z.infer<typeof ConnectorOAuthClientView>;

// ---------------------------------------------------------------- member-account shares (D-03, R7)

/** What a member's account is: a per-member connector or a personal keychain item. */
export const MemberAccountResourceKind = z.enum(["connector", "vault_item"]);
export type MemberAccountResourceKind = z.infer<typeof MemberAccountResourceKind>;

/**
 * A member's explicit, audited choice to let a bot use their account in one shared conversation (D-03): results
 * obtained with it are visible to that conversation's readers. Revoking is immediate (the tool gate re-decides).
 */
export const MemberAccountShare = z.object({
  id: Id,
  conversationId: Id,
  /**
   * `#channel`, an AI chat's title, or a DM / group DM named for the viewer by its other members ("your private chat
   * with Scout", 07.4-12); null only when the viewer can no longer read the conversation.
   */
  conversationName: z.string().nullable(),
  resourceKind: MemberAccountResourceKind,
  resourceId: Id,
  resourceName: z.string(),
  /** How many people could read the conversation when the share was granted. */
  readersAtGrant: z.number().int().nonnegative(),
  grantedAt: IsoDateTime,
});
export type MemberAccountShare = z.infer<typeof MemberAccountShare>;

/** `GET /api/v1/member-account-shares`: the caller's active shares. */
export const MemberAccountShareList = z.object({ shares: z.array(MemberAccountShare) });
export type MemberAccountShareList = z.infer<typeof MemberAccountShareList>;

/** `POST /api/v1/member-account-shares`: the owner is always the session user, never a field. */
export const CreateMemberAccountShareRequest = z.object({
  conversationId: Id,
  resourceKind: MemberAccountResourceKind,
  resourceId: Id,
});
export type CreateMemberAccountShareRequest = z.infer<typeof CreateMemberAccountShareRequest>;

/** Who would see results in a conversation (the share confirm dialog). `unbounded` = a group grant, not a list. */
export const ReadersPreview = z.object({
  conversationId: Id,
  /** As `MemberAccountShare.conversationName`, for the person previewing. */
  conversationName: z.string().nullable(),
  readers: z.number().int().nonnegative(),
  unbounded: z.boolean(),
});
export type ReadersPreview = z.infer<typeof ReadersPreview>;

// ---------------------------------------------------------------- member connections (Settings › Connections)

/** Why a connection needs reconnecting (R2): mapped from the terminal refresh or callback error. */
export const ConnectorReconnectReason = z.enum(["expired", "revoked", "provider_changed"]);
export type ConnectorReconnectReason = z.infer<typeof ConnectorReconnectReason>;

/** One per-member connector as the calling member sees it. Never a token or key: only the connection's state. */
export const MemberConnector = z.object({
  /** Credentials are added through a reviewed API definition. */
  api: z.literal(true).optional(),
  usable: z.boolean().optional(),
  accountCount: z.number().int().min(0).max(5).optional(),
  defaultAccountId: Id.nullable().optional(),
  serverId: Id,
  name: z.string(),
  safeName: z.string(),
  authMode: z.enum(["per_member_oauth", "per_member_secret"]),
  status: ConnectionStatus,
  connectedAt: IsoDateTime.nullable(),
  lastUsedAt: IsoDateTime.nullable(),
  /** Scopes granted to the member's token (empty for keys). */
  scopes: z.array(z.string()),
  oauthStatus: ConnectorOAuthStatus.nullable(),
  /** `per_member_secret`: where the member's key goes, so the form can say "sent as {header}: {prefix}…". */
  secretHeaderName: z.string().nullable(),
  secretHeaderPrefix: z.string().nullable(),
  /** "Connected as {account}" (R1): from an ID token's email or preferred_username; null for keys or when unknown. */
  accountLabel: z.string().max(200).nullable(),
  /** Only with `needs_reconnect` (R2). */
  reconnectReason: ConnectorReconnectReason.nullable(),
});
export type MemberConnector = z.infer<typeof MemberConnector>;

/** An owner's existing hosted sign-in, for display and withdrawal only. */
export const MemberHostedAccount = z.strictObject({
  id: Id,
  serverId: Id,
  name: z.string(),
  label: z.string().min(1).max(60),
  status: z.enum(["connected", "needs_reconnect"]),
  retryProbe: z.literal(true).optional(),
});
export type MemberHostedAccount = z.infer<typeof MemberHostedAccount>;

/** `GET /api/v1/connectors`. */
export const MemberConnectorList = z.object({
  connectors: z.array(MemberConnector),
  hostedAccounts: z.array(MemberHostedAccount).optional(),
  oauth: ConnectorOAuthUrls,
  /**
   * 07.4-14 (WINDOWS #196): false when the caller may not connect (`connector.connect` denied, e.g. Bots off). The list
   * is then the withdrawal view: only the member's own connections, which they may still disconnect.
   */
  canConnect: z.boolean().default(true),
});
export type MemberConnectorList = z.infer<typeof MemberConnectorList>;

/** A one-shot desktop loopback token (32 random bytes, base64url) and the release the API mints for it. */
const LoopbackToken = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);

/**
 * ADR-0116: where the installed desktop app listens for the end of a connector sign-in, on 127.0.0.1 only. The API
 * sends the consenting browser there with a one-time release; a browser on another machine reaches its own loopback
 * (nothing listens, or a listener for another token refuses), so the release never leaves the starting machine.
 */
export const ConnectorLoopback = z.strictObject({
  port: z.number().int().min(1024).max(65535),
  flowToken: LoopbackToken,
});
export type ConnectorLoopback = z.infer<typeof ConnectorLoopback>;

/** `POST /api/v1/connectors/:id/connect` body: empty, or the installed client's loopback. */
export const ConnectStartRequest = z.strictObject({ loopback: ConnectorLoopback.optional() });
export type ConnectStartRequest = z.infer<typeof ConnectStartRequest>;

/**
 * `POST /api/v1/connectors/:id/connect`: only where to send the browser; the flow state stays server-side. A start
 * from the installed desktop client with a loopback (ADR-0116) also gets `flowId`: the client opens the system
 * browser, waits for the release on its loopback and redeems it with `POST /connectors/oauth/complete`.
 */
export const ConnectStartResponse = z.object({ authorizeUrl: z.string(), flowId: Id.optional() });
export type ConnectStartResponse = z.infer<typeof ConnectStartResponse>;

/**
 * `POST /api/v1/connectors/oauth/complete`: redeem an installed sign-in. Only the session that started it, and only
 * with the release its own loopback received.
 */
export const ConnectorOAuthCompleteRequest = z.strictObject({ flowId: Id, release: LoopbackToken });
export type ConnectorOAuthCompleteRequest = z.infer<typeof ConnectorOAuthCompleteRequest>;

/** The installed sign-in's end: connected (one use), or failed with the closed code. */
export const ConnectorOAuthCompletion = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("connected"),
    serverId: Id,
    accountId: Id,
    connectionId: Id.optional(),
  }),
  z.strictObject({ status: z.literal("failed"), code: ConnectorErrorCode }),
]);
export type ConnectorOAuthCompletion = z.infer<typeof ConnectorOAuthCompletion>;

/** The installed workspace bridge's loopback calls (Electron main owns the listener). */
export const ConnectorLoopbackCommand = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("prepare") }),
  z.strictObject({ op: z.literal("await"), flowToken: LoopbackToken }),
  z.strictObject({ op: z.literal("cancel"), flowToken: LoopbackToken }),
]);
export type ConnectorLoopbackCommand = z.infer<typeof ConnectorLoopbackCommand>;
/** What `await` resolves to: the release the API sent to this machine's loopback, or why there is none. */
export const ConnectorLoopbackResult = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), release: LoopbackToken }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(["timeout", "cancelled"]) }),
]);
export type ConnectorLoopbackResult = z.infer<typeof ConnectorLoopbackResult>;

/** `PUT /api/v1/connectors/:id/secret`: the member's key for a `per_member_secret` connector. Write-only. */
export const ConnectSecretRequest = z.object({ value: z.string().min(1).max(8192) });
export type ConnectSecretRequest = z.infer<typeof ConnectSecretRequest>;

// ---------------------------------------------------------------- organization connection (07.14 D-03, D-06, D-11)

/** How the organization's account was obtained: an admin's OAuth sign-in, or OAuth client credentials. */
export const OrgConnectionMethod = z.enum(["oauth", "client_credentials"]);
export type OrgConnectionMethod = z.infer<typeof OrgConnectionMethod>;

/**
 * The organization's shared account on one server (`McpServer.orgConnection`). Served only to `mcp.manage`; never a
 * token, secret or secret id (strict: an extra key is refused, so none can be added by accident).
 */
export const OrgConnection = z.strictObject({
  method: OrgConnectionMethod,
  status: ConnectionStatus,
  /** "Connected as {account}": from an ID token's email or preferred_username; null for client credentials or unknown. */
  accountLabel: z.string().max(200).nullable(),
  /** Client credentials only: the client ID (an identifier, not a secret). */
  clientId: z.string().nullable(),
  /** Client credentials only: the token endpoint in use (discovered or admin-entered). */
  tokenEndpoint: z.string().nullable(),
  scopes: z.array(z.string()),
  /** The admin who connected it (null once they left the organization). */
  connectedBy: z.object({ id: Id, name: z.string() }).nullable(),
  connectedAt: IsoDateTime.nullable(),
  lastUsedAt: IsoDateTime.nullable(),
  /** Only with `needs_reconnect`. */
  reconnectReason: ConnectorReconnectReason.nullable(),
  /** Client credentials: whether a client secret is stored (it is never returned). */
  hasSecret: z.boolean(),
});
export type OrgConnection = z.infer<typeof OrgConnection>;

/**
 * `PUT /api/v1/connectors/:id/org-connection/client-credentials` and the Test sign-in's client credentials. The secret
 * is write-only: omitted = keep the stored one. `tokenEndpoint` omitted = the server's published metadata.
 */
export const ClientCredentialsInput = z.strictObject({
  clientId: z.string().trim().min(1).max(256),
  clientSecret: z.string().min(1).max(4096).optional(),
  tokenEndpoint: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .optional(),
});
export type ClientCredentialsInput = z.infer<typeof ClientCredentialsInput>;

/** UTF-8 bytes of `value` serialized as JSON (`Infinity` when it cannot be serialized): the bound of tool payloads. */
export function jsonBytes(value: unknown): number {
  try {
    const json = JSON.stringify(value);
    return json === undefined ? 0 : new TextEncoder().encode(json).length;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

// ================================================================ 07.26: find, proposals, bot accounts
//
// The contracts of `ocw_connector_find` (D-25, D-26), member proposals and the admin's test and approval (D-27, D-28),
// and a bot's fixed account (D-29 … D-32). This file must not import `./mcp` (which imports it): the few `mcp.ts`
// vocabularies needed here are local copies, pinned against their originals in `connectors.test.ts`.

/** A lowercase host name (or an IPv4 literal, or a bracketed IPv6 literal); never a port, a path or a wildcard. */
const ConnectorHost = z
  .string()
  .min(1)
  .max(253)
  .regex(
    /^(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*|\[[0-9a-f:.]+\])$/,
    "a lowercase host name",
  );

/** `McpTransport` without the sandbox: the API can only call a remote server (pinned in the tests). */
const ConnectorRemoteTransport = z.enum(["streamable-http", "sse"]);

/** `McpHeaderName` (pinned in the tests). */
const ConnectorHeaderName = z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "invalid header name");

// ---------------------------------------------------------------- find (D-25, D-26)

/** The find tool's bounds (D-25). */
export const CONNECTOR_FIND_LIMITS = Object.freeze({
  /** D-25: at most 5 finds in one turn. */
  perTurn: 5,
  /** D-25: at most 50 finds a day per bot. */
  perDay: 50,
  /** D-25: at most 5 results per group (catalog, directory, registry, keys). */
  perGroup: 5,
  /** D-25 step 2: the registry refuses a search under 3 characters (422), so it is not asked. */
  registryMinChars: 3,
  /** D-25: the query is 2–80 characters. */
  queryMin: 2,
  queryMax: 80,
} as const);

const FindQuery = z.string().trim().min(CONNECTOR_FIND_LIMITS.queryMin).max(CONNECTOR_FIND_LIMITS.queryMax);

/**
 * A server name in the official MCP registry (reverse-DNS namespace `/` server), its own published pattern. The only
 * registry text a model may read (D-26): the pattern leaves no room for spaces or sentences.
 */
export const ConnectorRegistryName = z
  .string()
  .min(3)
  .max(200)
  .regex(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/, "a registry name");
export type ConnectorRegistryName = z.infer<typeof ConnectorRegistryName>;

/** A registry version as published (semver-like); card and proposal only. */
const ConnectorRegistryVersion = z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/, "a registry version");

/** How the registry step went: `off` = disabled on this server, `too_short` = query under 3 characters (no request). */
export const ConnectorRegistryState = z.enum(["ok", "off", "failed", "too_short"]);
export type ConnectorRegistryState = z.infer<typeof ConnectorRegistryState>;

/**
 * One result's state for the asker: a catalog server (connected / not connected / needs reconnect / the
 * organization's account / this bot's fixed account), a service not in the catalog, or a keychain key the bot may or
 * may not use.
 */
export const ConnectorFindState = z.enum([
  "connected",
  "not_connected",
  "needs_reconnect",
  "organization",
  "bot_account",
  "not_in_catalog",
  "key_usable",
  "key_not_usable",
]);
export type ConnectorFindState = z.infer<typeof ConnectorFindState>;

/** How a result signs in: OAuth, a key, nothing, or not known (registry records). */
const ConnectorFindAuth = z.enum(["oauth", "key", "none", "unknown"]);

/**
 * One result as the MODEL reads it (D-26). The model reads only these fields: catalog names (admin-entered), our
 * directory's names, a registry record's pattern-checked `name` and remote host. Registry free text (title,
 * description, repository, website) exists only on cards (`ConnectorFindCandidate`), so a find never taints the turn.
 * Strict: a new field cannot slip in by accident.
 */
export const ConnectorFindModelItem = z.strictObject({
  name: z.string().min(1).max(200),
  host: ConnectorHost,
  auth: ConnectorFindAuth,
  state: ConnectorFindState,
  /** Checked by OCW: a catalog server or a directory entry (a registry record merged with one counts). */
  checked: z.boolean(),
});
export type ConnectorFindModelItem = z.infer<typeof ConnectorFindModelItem>;

const FindGroup = z.array(ConnectorFindModelItem).max(CONNECTOR_FIND_LIMITS.perGroup);

/**
 * The find tool's result for the model (D-25 order): the catalog, our directory, the registry (records) and the
 * asker's keys, the registry step's state, and which card the server posted (if any).
 */
export const ConnectorFindModelResult = z.strictObject({
  catalog: FindGroup,
  directory: FindGroup,
  registry: FindGroup,
  keys: FindGroup,
  registryState: ConnectorRegistryState,
  card: z.enum(["connect", "setup", "offer"]).optional(),
});
export type ConnectorFindModelResult = z.infer<typeof ConnectorFindModelResult>;

/** `POST /api/v1/connectors/find` (R10, the person's route): the same search for the person, optionally for a bot. */
export const ConnectorFindRequest = z.strictObject({ query: FindQuery, agentId: Id.optional() });
export type ConnectorFindRequest = z.infer<typeof ConnectorFindRequest>;

/** `POST /agent-channel/v1/connectors/find` (`ocw_connector_find`): bound to the delivered turn; decided as its asker. */
export const AgentChannelConnectorFind = z.strictObject({ eventId: Id, agentId: Id, query: FindQuery });
export type AgentChannelConnectorFind = z.infer<typeof AgentChannelConnectorFind>;

export const ConnectorFindRefusal = z.enum([
  "not_in_turn",
  "not_offered",
  "find_turn_limit",
  "find_daily_limit",
  "service_unavailable",
]);
export type ConnectorFindRefusal = z.infer<typeof ConnectorFindRefusal>;

/** The one fixed sentence per refusal the model reads: no placeholders, no ids. */
export const CONNECTOR_FIND_SENTENCES: Readonly<Record<ConnectorFindRefusal, string>> = Object.freeze({
  not_in_turn: "Searching for connectors is not available on this turn.",
  not_offered: "Searching for connectors is not available to you here.",
  find_turn_limit: "You already searched for connectors 5 times in this turn. Use what you found.",
  find_daily_limit: "You reached today's 50 connector searches. Try again tomorrow.",
  service_unavailable: "Connector search is not available right now. Try again later.",
});

export const AgentChannelConnectorFindResponse = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), result: ConnectorFindModelResult }),
  z.strictObject({ ok: z.literal(false), code: ConnectorFindRefusal, sentence: z.string().max(300) }),
]);
export type AgentChannelConnectorFindResponse = z.infer<typeof AgentChannelConnectorFindResponse>;

/** An OCW directory entry's id (`connector-directory.ts`), also a proposal's `directoryId`. */
export const ConnectorDirectoryId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/, "a directory id");
export type ConnectorDirectoryId = z.infer<typeof ConnectorDirectoryId>;

/**
 * One candidate on a card or in the propose dialog. Card and dialog only, rendered as plain text for the person;
 * never in the model result (D-26). `description` and `repository` are the registry publisher's untrusted text.
 */
export const ConnectorFindCandidate = z.strictObject({
  source: z.enum(["catalog", "directory", "registry", "key"]),
  name: z.string().min(1).max(200),
  description: z.string().max(300).nullable(),
  host: ConnectorHost,
  url: z.string().max(2000).nullable(),
  auth: ConnectorFindAuth,
  transport: ConnectorRemoteTransport.optional(),
  docsUrl: z.string().max(2000).optional(),
  repository: z.string().max(500).optional(),
  checked: z.boolean(),
  serverId: Id.optional(),
  directoryId: ConnectorDirectoryId.optional(),
  registryName: ConnectorRegistryName.optional(),
  registryVersion: ConnectorRegistryVersion.optional(),
});
export type ConnectorFindCandidate = z.infer<typeof ConnectorFindCandidate>;

/** The offer the server posts on a card (Propose / Add to the organization / Add a key) and the person's route shows. */
export const ConnectorFindOffer = z.strictObject({
  serviceName: z.string().min(1).max(80),
  variant: z.enum(["propose", "add", "key"]),
  candidates: z.array(ConnectorFindCandidate).max(20),
  /** A directory candidate is pre-selected; a registry-only result never is (D-61, CD: "never pre-select"). */
  selectedIndex: z.number().int().nonnegative().nullable(),
  /** `key`: the asker's existing key that matches, and whether this bot may use it. */
  key: z.strictObject({ label: z.string().min(1).max(120), botAllowed: z.boolean() }).optional(),
});
export type ConnectorFindOffer = z.infer<typeof ConnectorFindOffer>;

/** `POST /api/v1/connectors/find`'s answer: the model's result plus the offer view of the card (R10). */
export const ConnectorFindPersonResponse = z.strictObject({
  query: FindQuery,
  result: ConnectorFindModelResult,
  offer: ConnectorFindOffer.nullable(),
});
export type ConnectorFindPersonResponse = z.infer<typeof ConnectorFindPersonResponse>;

const CONNECTOR_URL_MAX = 2000;

/**
 * The comparison key of a connector URL: the scheme, the lowercase host without a trailing dot (IPv6 brackets kept),
 * a non-default port, the path without trailing slashes ("/" becomes "") and the query; the fragment is dropped.
 * `null` for a URL over 2000 characters, an unparsable one, a scheme other than http/https, or one with credentials.
 * D-25's merge (directory ↔ registry) and D-27's one-pending-proposal-per-URL rule compare this key, never names.
 */
export function normalizeConnectorUrl(raw: string): string | null {
  if (raw.length > CONNECTOR_URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host) return null;
  const port = url.port ? `:${url.port}` : "";
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${host}${port}${path}${url.search}`;
}

// ---------------------------------------------------------------- proposals (D-27, D-28)

export const CONNECTOR_PROPOSAL_LIMITS = Object.freeze({
  /** D-27: a proposal's note, and a rejection's reason. */
  notes: 280,
  /** D-27: pending proposals per member. */
  perMember: 5,
  /** D-27: pending proposals per organization. */
  perOrg: 50,
  /** D-27: a pending proposal expires after 30 days. */
  days: 30,
  /** D-28: a passing test id is valid 15 minutes. */
  testMinutes: 15,
} as const);

/** Optional text that becomes absent when it is empty after trimming. */
const OptionalNote = z
  .string()
  .trim()
  .max(CONNECTOR_PROPOSAL_LIMITS.notes)
  .transform((v) => (v === "" ? undefined : v))
  .optional();

export const ConnectorProposalSource = z.enum(["registry", "directory", "url"]);
export type ConnectorProposalSource = z.infer<typeof ConnectorProposalSource>;

export const ConnectorProposalStatus = z.enum(["pending", "approved", "rejected", "withdrawn", "expired"]);
export type ConnectorProposalStatus = z.infer<typeof ConnectorProposalStatus>;

/**
 * What an unauthenticated discovery saw after the proposal (D-27): sign-in at a host, a tool count, or unreachable;
 * `null` = still checking. Untrusted server data, reduced to hosts and counts.
 */
export const ConnectorProposalAuthHint = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("oauth"), host: ConnectorHost }),
    z.strictObject({ kind: z.literal("none"), tools: z.number().int().min(0).max(10_000) }),
    z.strictObject({ kind: z.literal("unreachable") }),
  ])
  .nullable();
export type ConnectorProposalAuthHint = z.infer<typeof ConnectorProposalAuthHint>;

/**
 * `POST /api/v1/connector-proposals` (R15): a member proposes an MCP server by URL, from a card (registry or directory)
 * or from Settings (URL). The route also applies `isMemberProposableUrl` (D-51).
 */
export const CreateConnectorProposalRequest = z
  .strictObject({
    url: z
      .string()
      .trim()
      .max(CONNECTOR_URL_MAX)
      .refine((v) => normalizeConnectorUrl(v) !== null, { message: "an http(s) address without a password" }),
    note: OptionalNote,
    source: ConnectorProposalSource.default("url"),
    registryName: ConnectorRegistryName.optional(),
    registryVersion: ConnectorRegistryVersion.optional(),
    directoryId: ConnectorDirectoryId.optional(),
    conversationId: Id.optional(),
    agentId: Id.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.source === "registry" && v.registryName === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["registryName"],
        message: "a registry proposal names its record",
      });
    }
    if (v.source === "directory" && v.directoryId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["directoryId"],
        message: "a directory proposal names its entry",
      });
    }
    if (v.source === "url" && (v.registryName !== undefined || v.directoryId !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message: "a URL proposal names no registry or directory entry",
      });
    }
    if (v.registryVersion !== undefined && v.registryName === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["registryVersion"],
        message: "a version needs its registry name",
      });
    }
  });
export type CreateConnectorProposalRequest = z.infer<typeof CreateConnectorProposalRequest>;

const proposalShape = {
  id: Id,
  url: z.string().max(CONNECTOR_URL_MAX),
  host: ConnectorHost,
  note: z.string().max(CONNECTOR_PROPOSAL_LIMITS.notes).nullable(),
  source: ConnectorProposalSource,
  registryName: ConnectorRegistryName.nullable(),
  registryVersion: ConnectorRegistryVersion.nullable(),
  directoryId: ConnectorDirectoryId.nullable(),
  authHint: ConnectorProposalAuthHint,
  status: ConnectorProposalStatus,
  /** A rejection's reason. */
  reason: z.string().max(CONNECTOR_PROPOSAL_LIMITS.notes).nullable(),
  /** The server an approval created. */
  serverId: Id.nullable(),
  conversationId: Id.nullable(),
  agentId: Id.nullable(),
  agentName: z.string().nullable(),
  createdAt: IsoDateTime,
  decidedAt: IsoDateTime.nullable(),
  expiresAt: IsoDateTime,
};

/** A proposal as its proposer sees it (`GET /me/connector-proposals`). */
export const ConnectorProposal = z.strictObject(proposalShape);
export type ConnectorProposal = z.infer<typeof ConnectorProposal>;

const PersonRef = z.strictObject({ id: Id, name: z.string() });

/** A proposal as an admin (`mcp.manage`) sees it: who proposed and decided it, and its Approvals inbox row. */
export const ConnectorProposalAdminView = z.strictObject({
  ...proposalShape,
  proposer: PersonRef,
  decidedBy: PersonRef.nullable(),
  approvalRequestId: Id.nullable(),
});
export type ConnectorProposalAdminView = z.infer<typeof ConnectorProposalAdminView>;

export const ConnectorProposalList = z.strictObject({ proposals: z.array(ConnectorProposal).max(200) });
export type ConnectorProposalList = z.infer<typeof ConnectorProposalList>;

export const ConnectorProposalAdminList = z.strictObject({
  proposals: z.array(ConnectorProposalAdminView).max(500),
  pendingCount: z.number().int().nonnegative(),
});
export type ConnectorProposalAdminList = z.infer<typeof ConnectorProposalAdminList>;

/**
 * The auth settings an admin types to test and approve a proposal: exactly `CreateMcpServerRequest`'s auth fields
 * (headers without `keep`, since nothing is stored for a test) plus client credentials. Values are held for the
 * request only, never stored or logged by the test (D-28); the approval re-validates the whole body with
 * `CreateMcpServerRequest` and the pinned URL.
 */
export const ProposalAuthSettings = z.strictObject({
  headers: z
    .array(z.strictObject({ name: ConnectorHeaderName, value: z.string().min(1).max(4000) }))
    .max(8)
    .optional(),
  memberHeaderName: ConnectorHeaderName.optional(),
  memberHeaderPrefix: z
    .string()
    .max(32)
    .regex(/^[\x20-\x7E]*$/, "printable characters only (no line breaks)")
    .optional(),
  oauthScopes: z.array(z.string().trim().min(1).max(200)).max(32).optional(),
  oauthClient: ConnectorOAuthClientInput.optional(),
  oauthUseCimd: z.boolean().optional(),
  clientCredentials: ClientCredentialsInput.optional(),
});
export type ProposalAuthSettings = z.infer<typeof ProposalAuthSettings>;

const ServerName = z.string().trim().min(1).max(80);

/** `POST /api/v1/connector-proposals/:id/test` (R15): the URL is the proposal's, never the body's. */
export const ProposalTestRequest = z.strictObject({
  name: ServerName.optional(),
  transport: ConnectorRemoteTransport,
  authMode: ConnectorAuthMode,
  settings: ProposalAuthSettings.default({}),
});
export type ProposalTestRequest = z.infer<typeof ProposalTestRequest>;

const TestId = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "a test id");

/**
 * `POST /api/v1/connector-proposals/:id/approve` (R15). The URL is pinned (D-28): it is the proposal's, so the body has
 * none; the test id binds the approval to a passing test of these settings.
 */
export const McpServerAudience = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("everyone") }),
  z.strictObject({ kind: z.literal("user"), userId: Id }),
  z.strictObject({
    kind: z.literal("units"),
    unitIds: z
      .array(Id)
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
]);
export type McpServerAudience = z.infer<typeof McpServerAudience>;
export const ProposalApproveRequest = z.strictObject({
  audience: McpServerAudience.optional(),
  testId: TestId,
  name: ServerName,
  transport: ConnectorRemoteTransport,
  authMode: ConnectorAuthMode,
  settings: ProposalAuthSettings.default({}),
});
export type ProposalApproveRequest = z.infer<typeof ProposalApproveRequest>;

/** Why a non-OAuth test failed: a closed set, never server text (UI-SPEC § 7.4). */
const TEST_FAILURES = ["signin_required", "headers_refused", "unreachable", "not_mcp", "timeout"] as const;
export const PROPOSAL_TEST_FAILURES = TEST_FAILURES;
export const ProposalTestFailure = z.enum(PROPOSAL_TEST_FAILURES);
export type ProposalTestFailure = z.infer<typeof ProposalTestFailure>;

export const PROPOSAL_TEST_FAILURE_SENTENCES: Readonly<Record<ProposalTestFailure, string>> = Object.freeze({
  signin_required: "The server asked for sign-in. Choose a sign-in mode.",
  headers_refused: "The server refused these headers.",
  unreachable: "Couldn't reach the server.",
  not_mcp: "The server didn't answer like an MCP server.",
  timeout: "The test took too long.",
});

/**
 * A test's result: the tools (non-OAuth modes; names and descriptions are server text, shown as plain text), the
 * sign-in diagnosis (OAuth modes: the `/connectors/oauth-test` steps), or a closed failure.
 */
export const ProposalTestResult = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("tools"),
    ok: z.literal(true),
    toolCount: z.number().int().nonnegative(),
    tools: z
      .array(
        z.strictObject({
          name: z.string().max(128),
          description: z.string().max(1000).nullable(),
          readOnly: z.boolean(),
          destructive: z.boolean(),
        }),
      )
      .max(200),
  }),
  z.strictObject({
    kind: z.literal("signin"),
    ok: z.boolean(),
    failure: ConnectorAuthFailure.nullable(),
    steps: z
      .array(
        z.strictObject({
          step: z.string().regex(/^[a-z_]{1,40}$/),
          status: z.enum(["ok", "failed", "skipped"]),
        }),
      )
      .max(7),
  }),
  z.strictObject({ kind: z.literal("failed"), ok: z.literal(false), failure: ProposalTestFailure }),
]);
export type ProposalTestResult = z.infer<typeof ProposalTestResult>;

/** The test's answer: a passing test has an id valid 15 minutes (D-28); a failing one has neither id nor expiry. */
export const ProposalTestResponse = z
  .strictObject({ testId: TestId.nullable(), expiresAt: IsoDateTime.nullable(), result: ProposalTestResult })
  .superRefine((v, ctx) => {
    const issued = v.testId !== null && v.expiresAt !== null;
    const none = v.testId === null && v.expiresAt === null;
    if (v.result.ok ? !issued : !none) {
      ctx.addIssue({
        code: "custom",
        path: ["testId"],
        message: "a passing test has a test id and an expiry, a failing one neither",
      });
    }
  });
export type ProposalTestResponse = z.infer<typeof ProposalTestResponse>;

/** `POST /api/v1/connector-proposals/:id/reject` (R15). */
export const ProposalRejectRequest = z.strictObject({ reason: OptionalNote });
export type ProposalRejectRequest = z.infer<typeof ProposalRejectRequest>;

export const PROPOSAL_REFUSAL_CODES = [
  "already_available",
  "already_proposed",
  "member_pending_cap",
  "org_pending_cap",
  "url_not_allowed",
  "test_required",
  "test_stale",
  "already_decided",
  "proposal_expired",
  "source_mismatch",
] as const;
export const ProposalRefusalCode = z.enum(PROPOSAL_REFUSAL_CODES);
export type ProposalRefusalCode = z.infer<typeof ProposalRefusalCode>;

/** One fixed sentence per refusal (UI-SPEC § 6.4, § 7.1, § 7.4). */
export const PROPOSAL_SENTENCES: Readonly<Record<ProposalRefusalCode, string>> = Object.freeze({
  already_available: "This server is already available. Connect your own account.",
  already_proposed: "Someone already proposed this. An admin will review it.",
  member_pending_cap:
    "You have 5 proposals waiting. Wait for a decision or withdraw one in Settings › Connections.",
  org_pending_cap: "Your organization has 50 proposals waiting. Try again later.",
  url_not_allowed: "This address can't be used. Private, local and addresses with a password aren't allowed.",
  test_required: "Run a test with these settings first.",
  test_stale: "The test no longer matches. Test again.",
  already_decided: "This proposal was already decided.",
  proposal_expired: "This proposal expired.",
  source_mismatch: "This address doesn't match the directory or registry entry it was proposed from.",
});

// ---------------------------------------------------------------- shared response schemas (plans 20, 28, 30)

/**
 * The answer of a connector offer card's action: a proposal was sent, the MCP server dialog opens prefilled (an
 * admin's Add to the organization), the keychain dialog opens prefilled (Add a key), or an existing key was chosen.
 */
export const ConnectorOfferActionResponse = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("proposed"), proposal: ConnectorProposal }),
  z.strictObject({
    kind: z.literal("mcp_prefill"),
    prefill: z.strictObject({
      name: ServerName,
      url: z.string().max(CONNECTOR_URL_MAX),
      transport: ConnectorRemoteTransport,
      authMode: ConnectorAuthMode.optional(),
      memberHeaderName: ConnectorHeaderName.optional(),
    }),
  }),
  z.strictObject({
    kind: z.literal("vault_prefill"),
    prefill: z.strictObject({
      name: z.string().trim().min(1).max(80),
      /** `VAULT_LIMITS.hosts` × `hostChars` (keychain.ts imports mcp.ts, so the numbers are pinned in the tests). */
      hosts: z.array(z.string().min(1).max(253)).min(1).max(16),
      header: ConnectorHeaderName,
      /** `VaultInjectionScheme` (pinned in the tests). */
      scheme: z.enum(["bearer", "basic", "raw"]),
      agentIds: z.array(Id).max(64),
    }),
  }),
  z.strictObject({ kind: z.literal("vault_item"), itemId: Id }),
]);
export type ConnectorOfferActionResponse = z.infer<typeof ConnectorOfferActionResponse>;

/** `POST /api/v1/agents/:id/connectors/:serverId/test` (R18): tools/list with the account the bot will use. */
export const BotConnectorTestResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    account: z.enum(["fixed", "member"]),
    accountLabel: z.string().max(200).nullable(),
    toolCount: z.number().int().nonnegative(),
    tools: z
      .array(z.strictObject({ name: z.string().max(128), readOnly: z.boolean(), destructive: z.boolean() }))
      .max(200),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(["own_account_missing", "needs_reconnect", "unreachable", "timeout", "not_mcp"]),
  }),
]);
export type BotConnectorTestResponse = z.infer<typeof BotConnectorTestResponse>;

// ---------------------------------------------------------------- bot fixed accounts (D-29 … D-32)
//
// A bot's fixed account for a per-member server is a credential sealed for the bot (a SecretReference), used by the
// connector proxy whoever asks (D-31). It never appears in a DTO: the sheet says only whether and as whom it is
// connected.

/** Why the fixed-account choice is disabled on the sheet (UI-SPEC § 8, U-16). */
export const BotAccountBlockedReason = z.enum([
  "org_credential_mode",
  "needs_mcp_manage",
  "needs_bot_configure",
]);
export type BotAccountBlockedReason = z.infer<typeof BotAccountBlockedReason>;

/** `GET /api/v1/agents/:id/connectors/:serverId/setup` (R18): the G3 sheet's data. Strict at every level. */
export const BotConnectorSetup = z.strictObject({
  preferences: z.array(ConnectorApprovalSetting).max(200).optional(),
  agentId: Id,
  agentName: z.string(),
  server: z.strictObject({
    id: Id,
    name: z.string(),
    /** The URL's host only, never the path. */
    host: ConnectorHost,
    /** `McpTransport` (pinned in the tests). */
    transport: z.enum(["streamable-http", "sse", "sandboxed-stdio"]),
    authMode: ConnectorAuthMode,
    scopes: z.array(z.string()).max(32),
    /** `McpServerStatus` (pinned in the tests). */
    status: z.enum(["pending", "probing", "ready", "error"]),
    lastProbeAt: IsoDateTime.nullable(),
    toolCount: z.number().int().nonnegative(),
  }),
  rules: z.strictObject({
    always: z.array(z.string()).max(200),
    afterOutside: z.array(z.string()).max(200),
    approver: z.enum(["asker", "admin"]).nullable(),
  }),
  account: z.strictObject({
    mode: z.enum(["member", "fixed", "organization"]),
    fixedAllowed: z.boolean(),
    blockedReason: BotAccountBlockedReason.nullable(),
  }),
  connection: z
    .strictObject({
      status: z.enum(["pending", "connected", "needs_reconnect"]),
      connectedAs: z.string().max(120).nullable(),
      connectedAt: IsoDateTime.nullable(),
    })
    .nullable(),
  canConfigure: z.boolean(),
});
export type BotConnectorSetup = z.infer<typeof BotConnectorSetup>;

/** `PUT /api/v1/agents/:id/connectors/:serverId/account` (R18). */
export const BotAccountModeRequest = z.strictObject({ mode: z.enum(["member", "fixed"]) });
export type BotAccountModeRequest = z.infer<typeof BotAccountModeRequest>;

export const BOT_ACCOUNT_REFUSAL_CODES = [
  "bot_account_not_allowed",
  "org_credential_mode",
  "not_per_member",
  "connection_not_found",
] as const;
export const BotAccountRefusalCode = z.enum(BOT_ACCOUNT_REFUSAL_CODES);
export type BotAccountRefusalCode = z.infer<typeof BotAccountRefusalCode>;

export const BOT_ACCOUNT_SENTENCES: Readonly<Record<BotAccountRefusalCode, string>> = Object.freeze({
  bot_account_not_allowed: "Only admins who manage MCP servers can give a team bot a fixed account.",
  org_credential_mode: "This server already uses the organization's account.",
  not_per_member: "A fixed account is only for servers where each person signs in.",
  connection_not_found: "This bot has no fixed account for this server.",
});

/** Names shown to the owner. The reserved selector "default" always follows the current default. */
export const CONNECTOR_ACCOUNTS_MAX = 5;
export const connectorLabelKey = (s: string) =>
  s.trim().normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
export const ConnectorAccountLabel = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .refine(
    (s) => !/[\p{Cc}\p{Cf}]/u.test(s) && connectorLabelKey(s) !== "default" && connectorLabelKey(s) !== "",
  );
export const ConnectorAccountChoice = z.enum(["default", "ask"]);
export type ConnectorAccountChoice = z.infer<typeof ConnectorAccountChoice>;
export const ConnectorAccount = z.strictObject({
  id: Id,
  label: z.string().min(1).max(60),
  accountLabel: z.string().max(200).nullable(),
  isDefault: z.boolean(),
  status: z.enum(["connected", "needs_reconnect"]),
  createdAt: IsoDateTime,
  scopes: z.array(z.string()),
  lastUsedAt: IsoDateTime.nullable(),
});
export type ConnectorAccount = z.infer<typeof ConnectorAccount>;
export const ConnectorAccountResult = z.strictObject({ account: ConnectorAccount });
export const ConnectorAccountRemoved = z.strictObject({ defaultAccountId: Id.nullable() });
export const ConnectorAccountCreate = z.strictObject({
  label: ConnectorAccountLabel,
  secret: ConnectSecretRequest.shape.value.optional(),
  loopback: ConnectorLoopback.optional(),
});
export type ConnectorAccountCreate = z.infer<typeof ConnectorAccountCreate>;
/** `POST /api/v1/connectors/:id/accounts/:accountId/reconnect`: a replacement key, or a sign-in (with a loopback). */
export const ConnectorAccountReconnect = z.strictObject({
  secret: z.string().min(1).max(8192).optional(),
  loopback: ConnectorLoopback.optional(),
});
export type ConnectorAccountReconnect = z.infer<typeof ConnectorAccountReconnect>;
export const ConnectorAccountPatch = z
  .strictObject({ label: ConnectorAccountLabel.optional(), isDefault: z.literal(true).optional() })
  .refine((p) => p.label !== undefined || p.isDefault === true);
export const ConnectorAccountCreateAnswer = z.union([
  z.strictObject({ account: ConnectorAccount }),
  z.strictObject({ authorizeUrl: z.string().max(16384), flowId: Id.optional() }),
]);
export type ConnectorAccountCreateAnswer = z.infer<typeof ConnectorAccountCreateAnswer>;
export const CONNECTOR_ACCOUNT_REFUSAL_CODES = [
  "connector_account_cap",
  "account_label_taken",
  "account_not_found",
  "account_choice_required",
  "account_not_applicable",
] as const;

export const CONNECTOR_NOTES_REFUSAL_CODES = ["notes_secret", "notes_too_long", "version_conflict"] as const;
export const ConnectorNotesPut = z.strictObject({
  text: z.string(),
  ifVersion: z.number().int().nonnegative(),
});
export const ConnectorNotes = z.strictObject({
  text: z.string().max(2048),
  version: z.number().int().positive(),
});
export type ConnectorNotes = z.infer<typeof ConnectorNotes>;
export const ToolModeRow = z.strictObject({
  tool: z.string(),
  effective: z.enum(["never", "always", "when_tainted"]),
  inherited: z.enum(["never", "always", "when_tainted"]),
  origin: z.strictObject({
    kind: z.enum(["company", "unit", "user", "none"]),
    unitName: z.string().optional(),
  }),
  personal: z.enum(["always", "when_tainted"]).optional(),
  personalRule: z.strictObject({ id: Id, version: z.number().int().positive() }).optional(),
  canEdit: z.boolean(),
});
export type ToolModeRow = z.infer<typeof ToolModeRow>;
export const ConnectorSheet = z.strictObject({
  server: z.strictObject({
    id: Id,
    name: z.string(),
    safeName: z.string(),
    enabled: z.boolean(),
    host: z.string().nullable(),
    mode: ConnectorAuthMode,
    api: z.literal(true).optional(),
    status: z.enum(["pending", "probing", "ready", "error"]),
    checkedAt: IsoDateTime.nullable(),
    lastError: z.string().optional(),
    accountChoice: ConnectorAccountChoice,
  }),
  accounts: z.array(ConnectorAccount).max(CONNECTOR_ACCOUNTS_MAX),
  tools: z.array(
    z.strictObject({
      name: z.string(),
      tool: z.string(),
      description: z.string().nullable(),
      readOnly: z.boolean(),
      destructive: z.boolean(),
    }),
  ),
  modes: z.array(ToolModeRow),
  personalRuleCounts: z.number().int().nonnegative().optional(),
  bots: z.array(
    z.strictObject({
      agentId: Id,
      name: z.string(),
      emoji: z.string().nullable(),
      level: z.enum(["off", "read", "all", "custom"]),
      on: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
      canEdit: z.boolean(),
    }),
  ),
  notes: ConnectorNotes.nullable(),
  usable: z.boolean(),
});
export type ConnectorSheet = z.infer<typeof ConnectorSheet>;
