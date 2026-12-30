import { randomUUID } from "node:crypto";
import {
  ApiConnectorDefinition,
  accountMethodForMode,
  CONNECTOR_ACCOUNT_AAD_FORMS,
  CONNECTOR_ACCOUNTS_MAX,
  type ConnectionStatus,
  type ConnectorAccountAudienceKind,
  type ConnectorAccountCustody,
  ConnectorAccountLabel,
  type ConnectorAccountMethod,
  type ConnectorAuthMode,
  type ConnectorReconnectReason,
  connectorLabelKey,
  isApiConnector,
  isOrgCredentialMode,
  isPerMemberMode,
  isProviderHostedMode,
} from "@ocw/contracts";
import {
  apiConnectorVersions,
  connectorAccounts,
  connectorOAuthClients,
  mcpServers,
  memberAccountShares,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { canonicalHash } from "../../lib/canonical-json";
import { egressFor, hostPortOf } from "../../lib/egress";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { reconnectReasonOfCode } from "../mcp";
import { providerToken } from "./advanced/credentials";
import { apiOAuthEgress } from "./api-oauth-egress";
import type { McpTarget } from "./mcp-client";
import {
  type ClientCredentialsToken,
  ConnectorOAuthError,
  clientCredentialsGrant,
  discover,
  discoverTokenEndpoint,
  refreshTokens,
  resourceCovers,
  revokeToken,
  type TokenBundle,
  type TokenEndpointDiscovery,
} from "./oauth";
import { connectionProviderFor, providerState } from "./providers/registry";
import type { ProviderAccountRef, ProviderContext } from "./providers/types";

/**
 * Custody of connector credentials for members, organizations and bots (ADR-0025, 0036, 0062, 0066).
 * In ADR-0017's shape, the token bundle (OAuth) or the member's key (secret mode) is sealed in `app.secrets` (kind
 * `connector_credential`); the rows hold state and display metadata only.
 *
 * - **Member** (`ConnectionKey`) rows bind new credentials to `${org}:${user}:connector:${serverId}:${connectionId}`.
 *   Migrated credentials retain the form without a connection id until explicitly replaced. Every query is
 *   keyed by the member's own user id inside `withTenant({ organizationId, userId })`: tenant RLS plus the restrictive
 *   owner-only policy (`post-migrate.sql`) make another member's row invisible (WINDOWS #170).
 * - **Organization** (`OrgConnectionKey`): the server's organization account sealed per server (07.40: custody `org`,
 *   AAD form 3 in `connector_accounts`, one per server), AAD `${org}:org:connector:${serverId}`, read inside `withTenant({ organizationId, userId: actingUserId })` (tenant
 *   RLS). The AADs cannot collide: a member AAD's second segment is a user UUID, never the literal `org`, so a bundle
 *   swapped from one principal to the other never opens.
 * - **Bot** (`BotConnectionKey`, 07.26 D-29, D-31): custody `bot` in `connector_accounts`, one fixed account per (bot,
 *   per-member server), AAD `${org}:agent:${agentId}:connector:${serverId}`, read inside `withTenant({ organizationId,
 *   userId: actingUserId })` (tenant RLS: any asker's proxy transaction reads the bot's row). Its second segment is the
 *   literal `agent`, never a user UUID or `org`, so it collides with neither other AAD; and its third names the bot, so
 *   one bot's seal never opens for another bot.
 * - The connector is resolved in the same tenant transaction for each principal, in its own modes only, so a row
 *   pointing at another organization's server, or at a server in the other principal's mode, is never read, refreshed
 *   or used (WINDOWS #169).
 * - Refresh is serialized across API instances (Redis `SET NX PX` + `select … for update` + re-read), one shared
 *   implementation for all three principals. Rotating refresh tokens are spent exactly once. The authorization server is
 *   re-discovered before each refresh; a different issuer is a reconnect, and the stored credentials are never sent to
 *   it (RFC 9207 spirit, Pitfall 3).
 * - Terminal failures commit `needs_reconnect` in their own transaction; transient ones change nothing. The dropped
 *   grant is then revoked best effort at the issuer that granted it, when its client is still known (WINDOWS #193).
 * - Nothing here logs or returns a token, refresh token, key or client secret outside `AccessToken.headerValue`, which
 *   the caller sends upstream and redacts (`secretParts`).
 */

type ServerRow = typeof mcpServers.$inferSelect;

export const connectionAad = (
  organizationId: string,
  userId: string,
  serverId: string,
  connectionId?: string,
) => `${organizationId}:${userId}:connector:${serverId}${connectionId ? `:${connectionId}` : ""}`;
/** The organization's AAD for a server's shared account (07.14 PD-04). */
export const orgConnectionAad = (organizationId: string, serverId: string) =>
  `${organizationId}:org:connector:${serverId}`;
/** A bot's AAD for its fixed account on a per-member server (07.26 D-29): bound to the bot and the server. */
export const botConnectionAad = (organizationId: string, agentId: string, serverId: string) =>
  `${organizationId}:agent:${agentId}:connector:${serverId}`;

/** The facts of a `connector_accounts` row its AAD and refresh lock are derived from (07.40 D-05). */
export interface AccountSealFacts {
  organizationId: string;
  serverId: string;
  id: string;
  aadForm: number | null;
  ownerUserId: string | null;
  agentId: string | null;
}

const must = (value: string | null, what: string): string => {
  if (!value) throw new Error(`connector account without ${what}`);
  return value;
};

/**
 * The AAD a connector account's secret was sealed with, from its stored form (07.40 D-05): forms 1, 2, 3 and 5 are
 * byte-identical to the strings sealed before 07.40 (so nothing is re-encrypted), form 4 is the shared organization
 * account's own `${org}:org:connector:${server}:${account}`. Its second segment is the literal `org`, so it collides
 * with no member or bot AAD, and its suffix keeps two shared accounts of one server apart. An unknown form fails closed.
 */
export function accountAad(a: AccountSealFacts): string {
  switch (a.aadForm) {
    case 1:
      return connectionAad(a.organizationId, must(a.ownerUserId, "an owner"), a.serverId);
    case 2:
      return connectionAad(a.organizationId, must(a.ownerUserId, "an owner"), a.serverId, a.id);
    case 3:
      return orgConnectionAad(a.organizationId, a.serverId);
    case 4:
      return `${orgConnectionAad(a.organizationId, a.serverId)}:${a.id}`;
    case 5:
      return botConnectionAad(a.organizationId, must(a.agentId, "a bot"), a.serverId);
    default:
      throw new Error("unknown connector account AAD form");
  }
}

/** An access token expiring within this window is refreshed before use. */
export const REFRESH_WINDOW_MS = 60_000;
/** Cross-instance refresh lock (Redis NX) and how long a caller waits for another refresh to land. */
const REFRESH_LOCK_MS = 30_000;
const REFRESH_WAIT_MS = 35_000;
const REFRESH_POLL_MS = 100;
export const refreshLockKey = (connectionId: string) => `ocw:conn:refresh:${connectionId}`;
/** The organization's refresh lock is per server: there is one organization connection per server. */
export const orgRefreshLockKey = (serverId: string) => `ocw:conn:refresh:org:${serverId}`;
/** A bot's refresh lock is per bot connection row (one row per bot and server). */
export const botRefreshLockKey = (rowId: string) => `ocw:conn:refresh:bot:${rowId}`;
/**
 * The refresh lock of a connector account, from its AAD form (07.40, Pitfall 5): the earlier forms keep their earlier
 * keys, so an instance still on the earlier code and one on this code serialize on the same lock during a rolling
 * deploy and a rotating refresh token is never spent twice; a shared account (form 4) locks per account.
 */
export function accountLockKey(a: Pick<AccountSealFacts, "id" | "serverId" | "aadForm">): string {
  switch (a.aadForm) {
    case 1:
    case 2:
      return refreshLockKey(a.id);
    case 3:
      return orgRefreshLockKey(a.serverId);
    case 4:
      return `ocw:conn:refresh:account:${a.id}`;
    case 5:
      return botRefreshLockKey(a.id);
    default:
      throw new Error("unknown connector account AAD form");
  }
}
const RELEASE_LOCK =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const LAST_ERROR_MAX = 64;

/** The sealed value of a connection. */
const OAuthBundle = z.object({
  kind: z.literal("oauth"),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().nullable(),
  scopes: z.array(z.string()),
  issuer: z.string(),
  clientId: z.string(),
  resource: z.string(),
  tokenEndpoint: z.string(),
  revocationEndpoint: z.string().nullable(),
  authMethod: z.string(),
  accountLabel: z.string().nullable(),
  /** Epoch ms of the last refresh (a forced refresh within the lock window reuses it). */
  refreshedAt: z.number().optional(),
  /**
   * Epoch ms when the current access token was obtained (07.14 review WR-04): with `expiresAt` it gives the token's
   * lifetime, which bounds the refresh window. Absent on bundles stored before it (the fixed 60 s window applies).
   */
  issuedAt: z.number().optional(),
});
/**
 * A member's key. `serverUrl` is the server URL it was entered for (07.14 review CR-01): it is sent only while the
 * server still has that URL. Keys stored before it was recorded have none; a URL change on their server destroys them
 * (the registry's confirmation), so they never meet another URL.
 */
const SecretBundle = z.object({
  kind: z.literal("secret"),
  value: z.string().min(1),
  serverUrl: z.string().optional(),
});
/**
 * The organization's client credentials (07.14 D-03, PD-07): the client and where its secret may go (the token endpoint
 * of the issuer pinned at save time; null = an admin-entered Token URL without metadata), with the current token. There
 * is no refresh token: a renewal is a new grant with the same secret.
 */
const ClientCredentialsBundle = z.object({
  kind: z.literal("client_credentials"),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
  tokenEndpoint: z.string(),
  issuer: z.string().nullable(),
  resource: z.string(),
  revocationEndpoint: z.string().nullable(),
  authMethod: z.enum(["client_secret_basic", "client_secret_post"]),
  /** The scopes asked for (empty = none sent); the row keeps the granted ones. */
  scopes: z.array(z.string()),
  accessToken: z.string().min(1).optional(),
  expiresAt: z.number().optional(),
  /** Epoch ms of the last grant (a forced re-grant within the lock window reuses it). */
  refreshedAt: z.number().optional(),
  /**
   * Epoch ms when the current access token was obtained (07.14 review WR-04): with `expiresAt` it gives the token's
   * lifetime, which bounds the refresh window. Absent on bundles stored before it (the fixed 60 s window applies).
   */
  issuedAt: z.number().optional(),
});
export const StoredBundle = z.discriminatedUnion("kind", [
  OAuthBundle,
  SecretBundle,
  ClientCredentialsBundle,
]);
export type StoredBundle = z.infer<typeof StoredBundle>;
type OAuthBundle = z.infer<typeof OAuthBundle>;
export type ClientCredentialsBundle = z.infer<typeof ClientCredentialsBundle>;

/**
 * The sealed client-credentials bundle of a save (pure): where the secret goes (the discovered endpoint, else the
 * admin's), the pinned issuer, the resource, the auth method the grant used, the scopes asked for and the token.
 */
export function ccBundleFrom(
  discovery: Pick<TokenEndpointDiscovery, "issuer" | "resource" | "revocationEndpoint">,
  input: { clientId: string; clientSecret: string; tokenEndpoint: string; scopes: string[] },
  token: ClientCredentialsToken,
): ClientCredentialsBundle {
  return {
    kind: "client_credentials",
    clientId: input.clientId,
    clientSecret: input.clientSecret,
    tokenEndpoint: input.tokenEndpoint,
    issuer: discovery.issuer,
    resource: discovery.resource,
    revocationEndpoint: discovery.revocationEndpoint,
    authMethod: token.authMethod,
    scopes: [...input.scopes],
    accessToken: token.accessToken,
    expiresAt: token.expiresAt,
    issuedAt: Date.now(),
    // No `refreshedAt`: a token refused right after the save is re-granted (only a re-grant opens the reuse window).
  };
}

export const oauthBundleOf = (b: TokenBundle): OAuthBundle => ({
  kind: "oauth",
  accessToken: b.accessToken,
  ...(b.refreshToken ? { refreshToken: b.refreshToken } : {}),
  expiresAt: b.expiresAt,
  scopes: b.scopes,
  issuer: b.issuer,
  clientId: b.clientId,
  resource: b.resource,
  tokenEndpoint: b.tokenEndpoint,
  revocationEndpoint: b.revocationEndpoint,
  authMethod: b.authMethod,
  accountLabel: b.accountLabel,
  // The code exchange or refresh that produced it has just answered.
  issuedAt: Date.now(),
});

const tokenBundleOf = (b: OAuthBundle): TokenBundle => ({
  accessToken: b.accessToken,
  ...(b.refreshToken ? { refreshToken: b.refreshToken } : {}),
  expiresAt: b.expiresAt,
  scopes: b.scopes,
  issuer: b.issuer,
  clientId: b.clientId,
  resource: b.resource,
  tokenEndpoint: b.tokenEndpoint,
  revocationEndpoint: b.revocationEndpoint,
  authMethod: b.authMethod,
  accountLabel: b.accountLabel,
});

/**
 * What RFC 7009 revocation needs of a client-credentials bundle: its access token (there is no refresh token), at the
 * revocation endpoint published with the pinned issuer, never one an admin typed (null then: nothing is sent).
 */
function ccRevocationOf(b: ClientCredentialsBundle): TokenBundle | null {
  if (!b.accessToken || !b.revocationEndpoint) return null;
  return {
    accessToken: b.accessToken,
    expiresAt: b.expiresAt ?? null,
    scopes: b.scopes,
    issuer: b.issuer ?? "",
    clientId: b.clientId,
    resource: b.resource,
    tokenEndpoint: b.tokenEndpoint,
    revocationEndpoint: b.revocationEndpoint,
    authMethod: b.authMethod,
    accountLabel: null,
  };
}

/** A member's own credential for a per-member connector (07.4). */
export interface ConnectionKey {
  connectionId?: string;
  organizationId: string;
  userId: string;
  serverId: string;
}

/**
 * The organization's shared credential for an organization-account server (07.14 PD-04). `actingUserId` is the human
 * on whose request it is used (the turn's member, the admin who connects or re-probes): the tenant transaction and its
 * audit rows carry them. Null for system work.
 */
export interface OrgConnectionKey {
  organizationId: string;
  serverId: string;
  principal: "organization";
  actingUserId: string | null;
}

/**
 * A bot's fixed account for a per-member server (07.26 D-29, D-31): one per (bot, server), sealed for the bot, used by
 * the connector proxy whoever asks the bot. `actingUserId` is the human on whose request it is used (the turn's human,
 * the person who connects it): the tenant transaction and its audit rows carry them. Null for system work.
 */
export interface BotConnectionKey {
  organizationId: string;
  agentId: string;
  serverId: string;
  principal: "bot";
  actingUserId: string | null;
}

/**
 * One connector account by id (07.40 D-03, D-04): the account a resolver picked among the caller's candidates
 * (`connector_account_candidates` + `pickAccount`), never a body field. `custody` is the row's and is checked again when
 * the row is read; its AAD and refresh lock come from the row's stored form. `actingUserId` is the human on whose request
 * it is used (the tenant transaction and its audit rows carry them).
 */
export interface AccountKey {
  principal: "account";
  accountId: string;
  /** Only the executor supplies this, from the definition locked when claiming the call. */
  apiVersionId?: string;
  custody: ConnectorAccountCustody;
  organizationId: string;
  serverId: string;
  actingUserId: string | null;
}

export type CredentialKey = ConnectionKey | OrgConnectionKey | BotConnectionKey | AccountKey;

export const isOrgKey = (key: CredentialKey): key is OrgConnectionKey =>
  "principal" in key && key.principal === "organization";

export const isBotKey = (key: CredentialKey): key is BotConnectionKey =>
  "principal" in key && key.principal === "bot";

export const isAccountKey = (key: CredentialKey): key is AccountKey =>
  "principal" in key && key.principal === "account";

/** Whose custody a key's credential is in, whatever the key's shape. */
export function keyCustody(key: CredentialKey): ConnectorAccountCustody {
  if (isAccountKey(key)) return key.custody;
  if (isOrgKey(key)) return "org";
  if (isBotKey(key)) return "bot";
  return "member";
}

/**
 * The credential a call to this server uses (pure): the organization's for the org modes; for a per-member server, the
 * bot's fixed account when the caller read one in use for the turn's bot (`opts.botAccount`, 07.26 D-31, chosen
 * explicitly: this function never reads a row), else the caller's own. An organization mode never yields a bot key.
 */
export function credentialKeyOf(
  server: { id: string; authMode: ConnectorAuthMode },
  ctx: { organizationId: string; userId: string },
  opts: { botAccount?: { agentId: string } | null; connectionId?: string | null } = {},
): CredentialKey {
  if (isOrgCredentialMode(server.authMode)) {
    return {
      organizationId: ctx.organizationId,
      serverId: server.id,
      principal: "organization",
      actingUserId: ctx.userId,
    };
  }
  if (opts.botAccount && isPerMemberMode(server.authMode)) {
    return {
      organizationId: ctx.organizationId,
      agentId: opts.botAccount.agentId,
      serverId: server.id,
      principal: "bot",
      actingUserId: ctx.userId,
    };
  }
  return {
    organizationId: ctx.organizationId,
    userId: ctx.userId,
    serverId: server.id,
    ...(opts.connectionId ? { connectionId: opts.connectionId } : {}),
  };
}

/**
 * What the connector proxy sends upstream. `secretParts` = every string to redact from what comes back. `url` = the
 * server URL the credential was checked against (07.14 review CR-01): the caller sends it there and nowhere else, and
 * refuses when the server it is about to call has another URL.
 */
export type AccessToken =
  | {
      ok: true;
      headerName: string;
      headerValue: string;
      secretParts: string[];
      url: string;
      target?: McpTarget;
    }
  | { ok: false; reason: "not_connected" | "needs_reconnect" };

/** The authorization server could not be reached for a refresh: nothing was cleared, try again later. */
export class ConnectorTokenUnavailableError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`connector token unavailable: ${code}`);
    this.name = "ConnectorTokenUnavailableError";
    this.code = code;
  }
}

// ---------------------------------------------------------------- lookups

/** A per-member connector of the tx's organization (RLS), or null: another organization's id is never resolved. */
export async function perMemberServer(tx: Tx, serverId: string, lock = false): Promise<ServerRow | null> {
  const q = tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  // `for share`: members store concurrently, while the registry's URL or mode change (`for update`) waits, or has
  // already committed and is the version read here.
  const [row] = lock ? await q.for("share") : await q;
  return row && isPerMemberMode(row.authMode) ? row : null;
}

/**
 * An organization-account server (`org_oauth` / `org_client_credentials`) of the tx's organization (RLS), or null.
 * `lock` takes the server row (`for update`): a store holds it so that a concurrent mode switch or delete waits.
 */
export async function orgAccountServer(tx: Tx, serverId: string, lock = false): Promise<ServerRow | null> {
  const q = tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row && isOrgCredentialMode(row.authMode) ? row : null;
}

/**
 * The organization's stored client credentials of a server, opened in the caller's tenant transaction (RLS: another
 * organization's server is never read), or null. For the save route (keep the secret when it is omitted) and the Test
 * sign-in (use the stored values when the form omits them). Never logged or returned to a client.
 */
export async function orgClientCredentialsOf(
  tx: Tx,
  core: Core,
  serverId: string,
): Promise<ClientCredentialsBundle | null> {
  if (!(await orgAccountServer(tx, serverId))) return null;
  const row = await primaryOrgAccount(tx, serverId);
  if (!row?.secretId) return null;
  const { organizationId } = tenantOf(tx);
  try {
    const bundle = StoredBundle.parse(
      JSON.parse(await core.secrets.revealSealed(tx, row.secretId, aadOf(organizationId, row))),
    );
    return bundle.kind === "client_credentials" ? bundle : null;
  } catch {
    return null;
  }
}

type AccountRow = typeof connectorAccounts.$inferSelect;
/** A connector account that holds a credential (`connected` or `needs_reconnect`): a `pending` bot choice holds none. */
type LiveAccountRow = AccountRow & { status: "connected" | "needs_reconnect" };
/** A member's own account (custody `member`), with `userId` naming its owner as the earlier member rows did. */
export type MemberAccountRow = LiveAccountRow & { userId: string };

const live = (row: AccountRow | null | undefined): LiveAccountRow | null =>
  row && row.status !== "pending" ? { ...row, status: row.status } : null;
const asMember = (row: AccountRow | null | undefined): MemberAccountRow | null => {
  const r = live(row);
  return r?.custody === "member" && r.ownerUserId ? { ...r, userId: r.ownerUserId } : null;
};
const holdsCredential = () => inArray(connectorAccounts.status, ["connected", "needs_reconnect"]);

/**
 * A bot's fixed account (custody `bot`, 07.26 D-29) as its callers name it: `connectedAs` is the provider's account
 * label (the account's `account_label`), `connectedBy` the person who set it up (its `created_by`).
 */
export type BotAccountRow = AccountRow & {
  agentId: string;
  connectedAs: string | null;
  connectedBy: string | null;
};
export const asBotAccount = (row: AccountRow | null | undefined): BotAccountRow | null =>
  row?.custody === "bot" && row.agentId
    ? { ...row, agentId: row.agentId, connectedAs: row.accountLabel, connectedBy: row.createdBy }
    : null;

/** Calls, failure notices and usage stamps must address the same account even after a default changes. */
function memberAccountFilter(userId: string, serverId: string, connectionId?: string) {
  return and(
    eq(connectorAccounts.custody, "member"),
    eq(connectorAccounts.ownerUserId, userId),
    eq(connectorAccounts.serverId, serverId),
    connectionId === undefined
      ? eq(connectorAccounts.isDefault, true)
      : eq(connectorAccounts.id, connectionId),
  );
}

/**
 * The `connector_accounts` row a credential key names (07.40 D-05), whatever its shape: an account by id (of the key's
 * server and custody), a member's own account (`connectionId`, else the default), the organization's account sealed per
 * server (AAD form 3, the one an organization connection became), or a bot's fixed account for (bot, server). Only a
 * row that holds a credential.
 */
function accountFilter(key: CredentialKey): SQL | undefined {
  if (isAccountKey(key))
    return and(
      eq(connectorAccounts.id, key.accountId),
      eq(connectorAccounts.serverId, key.serverId),
      eq(connectorAccounts.custody, key.custody),
      key.apiVersionId ? eq(connectorAccounts.apiVersionId, key.apiVersionId) : undefined,
      holdsCredential(),
    );
  if (isBotKey(key))
    return and(
      eq(connectorAccounts.custody, "bot"),
      eq(connectorAccounts.agentId, key.agentId),
      eq(connectorAccounts.serverId, key.serverId),
      holdsCredential(),
    );
  if (isOrgKey(key))
    return and(
      eq(connectorAccounts.custody, "org"),
      eq(connectorAccounts.aadForm, 3),
      eq(connectorAccounts.serverId, key.serverId),
      holdsCredential(),
    );
  return and(memberAccountFilter(key.userId, key.serverId, key.connectionId), holdsCredential());
}

/**
 * Reads the account a filter names, optionally locked (`for update`: a row that stops matching while the lock is awaited,
 * a default that moved, is skipped by PostgreSQL's re-check).
 */
async function readAccount(tx: Tx, where: SQL | undefined, lock = false): Promise<AccountRow | null> {
  const q = tx.select().from(connectorAccounts).where(where).limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return row ?? null;
}

/** The account a credential key names (`accountFilter`), only while it holds a credential, optionally locked. */
async function credentialAccount(tx: Tx, key: CredentialKey, lock = false): Promise<LiveAccountRow | null> {
  return live(await readAccount(tx, accountFilter(key), lock));
}

/** The member's own account of a connector (RLS: owner only), the default unless one is named, optionally locked. */
export async function ownConnection(
  tx: Tx,
  userId: string,
  serverId: string,
  lock = false,
  connectionId?: string,
): Promise<MemberAccountRow | null> {
  return asMember(await readAccount(tx, memberAccountFilter(userId, serverId, connectionId), lock));
}

/**
 * The organization connection Settings shows and manages (07.40 review MD-02), by the rule `primaryOrgAccounts` in
 * `mcp/service.ts` applies: the server's per-server account (AAD form 3), else its oldest company-wide shared account
 * holding a sign-in or client credentials (form 4). Connect, Client credentials and Disconnect act on this one account,
 * so they never add a second company account beside the one shown (which would tie every unlabeled call). Tenant RLS;
 * optionally locked.
 */
async function primaryOrgAccount(
  tx: Tx,
  serverId: string,
  lock = false,
  accountId?: string,
): Promise<LiveAccountRow | null> {
  const q = tx
    .select()
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.custody, "org"),
        eq(connectorAccounts.serverId, serverId),
        accountId ? eq(connectorAccounts.id, accountId) : undefined,
        inArray(connectorAccounts.method, ["oauth", "client_credentials"]),
        holdsCredential(),
        sql`(${connectorAccounts.aadForm} = 3 or ${connectorAccounts.audienceKind} = 'company')`,
      ),
    )
    .orderBy(
      desc(sql`${connectorAccounts.aadForm} = 3`),
      asc(connectorAccounts.createdAt),
      asc(connectorAccounts.id),
    )
    .limit(1);
  const [row] = lock ? await q.for("update") : await q;
  return live(row);
}

/**
 * The key of the organization connection Settings shows (`primaryOrgAccount`), for Settings › MCP servers Re-probe
 * (07.40 review MD-03): an `AccountKey` of exactly that account, opened under its own AAD form, with its audience for
 * the audit. Null when the server has none. The caller has decided `mcp.manage`.
 */
export async function primaryOrgAccountKey(
  tx: Tx,
  serverId: string,
  actingUserId: string,
): Promise<{ key: AccountKey; audience: ConnectorAccountAudienceKind } | null> {
  const row = await primaryOrgAccount(tx, serverId);
  if (!row) return null;
  return {
    key: {
      principal: "account",
      accountId: row.id,
      custody: "org",
      organizationId: tenantOf(tx).organizationId,
      serverId,
      actingUserId,
    },
    audience: row.audienceKind,
  };
}

/** A bot's fixed account of a server in any status (a `pending` choice included; tenant RLS), optionally locked. */
/**
 * 07.41-25 security review: one account credential's version (a bot's, a shared or a member's account), its row and its
 * connection time (a new sign-in or key re-sealed on the same row moves it; a token refresh does not). A hash of ids
 * and a time only, never a secret. Computed from the row a store returns, inside the storing transaction, so a connect
 * receipt's Undo names exactly the credential that connect sealed.
 */
export function accountVersionOf(row: { id: string; connectedAt: string | Date | null }): string {
  const at = row.connectedAt === null ? null : new Date(row.connectedAt).toISOString();
  return canonicalHash({ v: 1, id: row.id, connectedAt: at });
}

/** 07.41-25 security review: the bot's account changed since a connect card was posted or tapped; nothing was written. */
export class BotAccountChangedError extends Error {
  constructor() {
    super("bot account changed since");
    this.name = "BotAccountChangedError";
  }
}

/**
 * 07.41-25 security review: whether the bot holds a credential on the server (`connected` or `needs_reconnect`), read in
 * the caller's transaction (tenant RLS). A connect card is posted, tapped and sealed only while it holds none.
 */
export async function botCredentialHeld(tx: Tx, agentId: string, serverId: string): Promise<boolean> {
  const row = await anyBotAccount(tx, agentId, serverId);
  return row !== null && row !== undefined && row.status !== "pending";
}

const anyBotAccount = (tx: Tx, agentId: string, serverId: string, lock = false) =>
  readAccount(
    tx,
    and(
      eq(connectorAccounts.custody, "bot"),
      eq(connectorAccounts.agentId, agentId),
      eq(connectorAccounts.serverId, serverId),
    ),
    lock,
  );

/** The fields of a credential row the shared custody code reads: a `connector_accounts` row holding a credential. */
type CredentialRow = Pick<
  LiveAccountRow,
  | "id"
  | "serverId"
  | "status"
  | "secretId"
  | "aadForm"
  | "ownerUserId"
  | "agentId"
  | "method"
  | "providerExternalId"
>;

type CredentialUpdate = Partial<
  Pick<AccountRow, "status" | "secretId" | "lastError" | "accessExpiresAt" | "scopes" | "updatedAt">
>;

/**
 * Where one principal's credential lives (PD-04; 07.40 D-05): the account row lookup and its lock, the server lookup in
 * that custody's modes, the AAD and refresh lock key from the row's stored form, the `needs_reconnect` / refreshed
 * writes and the audit names. `refreshAttempt`, `refreshSerialized`, `current` and `markInTx` are written once over it.
 */
interface CredentialStore {
  tenant: { organizationId: string; userId: string | null };
  serverId: string;
  aad: (row: CredentialRow) => string;
  /** Bundle kinds this custody may hold (the row's method narrows them to one): anything else fails closed. */
  kinds: ReadonlySet<StoredBundle["kind"]>;
  lockKey(row: CredentialRow): string;
  server(tx: Tx): Promise<ServerRow | null>;
  row(tx: Tx, lock?: boolean): Promise<CredentialRow | null>;
  update(tx: Tx, row: CredentialRow, set: CredentialUpdate): Promise<void>;
  audit(row: CredentialRow): { needsReconnect: string; resourceType: string };
}

const MEMBER_KINDS: ReadonlySet<StoredBundle["kind"]> = new Set(["oauth", "secret"]);
/** Declared APIs can use a client pair as their non-interactive credential. Legacy MCP modes are unchanged. */
export function isApiClientCredentials(
  server: Pick<ServerRow, "authMode" | "transport">,
  method: ConnectorAccountMethod,
) {
  return (
    method === "client_credentials" &&
    isApiConnector(server.transport) &&
    server.authMode === "per_member_secret"
  );
}
async function checkMemberKind(
  tx: Tx,
  input: { serverId: string; bundle: StoredBundle; apiVersionId?: string },
) {
  if (MEMBER_KINDS.has(input.bundle.kind)) return;
  const server = await perMemberServer(tx, input.serverId, true);
  if (!input.apiVersionId || !server || !isApiClientCredentials(server, input.bundle.kind))
    throw new Error("not a member credential");
}
const ORG_KINDS: ReadonlySet<StoredBundle["kind"]> = new Set(["oauth", "client_credentials"]);
/** 07.40-14: a shared organization-custody account by id may hold any method; its stored `method` narrows it to one. */
const SHARED_KINDS: ReadonlySet<StoredBundle["kind"]> = new Set(["oauth", "secret", "client_credentials"]);

/**
 * The server a key's credential may be used on, read in its custody's modes (tenant RLS). 07.40-14 (plans 13 and 15):
 * an organization-custody account sealed since 07.40 (AAD form 4), named by id, may also sit on a per-member server, and
 * is used there only while the server's mode still takes that account's method. Every other organization credential is
 * used only on an organization-credential server; member and bot credentials only on a per-member server.
 */
async function custodyServer(tx: Tx, key: CredentialKey): Promise<ServerRow | null> {
  if (keyCustody(key) !== "org" || isAccountKey(key)) {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, key.serverId));
    if (!server) return null;
    if (isProviderHostedMode(server.authMode)) return isAccountKey(key) ? server : null;
    if (keyCustody(key) !== "org") return isPerMemberMode(server.authMode) ? server : null;
  }
  const org = await orgAccountServer(tx, key.serverId);
  if (org || !isAccountKey(key)) return org;
  const server = await perMemberServer(tx, key.serverId);
  if (!server) return null;
  const [row] = await tx
    .select({ method: connectorAccounts.method, aadForm: connectorAccounts.aadForm })
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.id, key.accountId),
        eq(connectorAccounts.serverId, key.serverId),
        eq(connectorAccounts.custody, "org"),
      ),
    )
    .limit(1);
  return row?.aadForm === CONNECTOR_ACCOUNT_AAD_FORMS.org &&
    (accountMethodForMode(server.authMode) === row.method || isApiClientCredentials(server, row.method))
    ? server
    : null;
}
/** A published version can move the catalog's path. Only the account's live pin selects a call target. */
async function credentialServer(tx: Tx, key: CredentialKey): Promise<ServerRow | null> {
  const server = await custodyServer(tx, key);
  const versionId = isAccountKey(key) && key.apiVersionId;
  if (!server || !isApiConnector(server.transport)) return versionId ? null : server;
  if (!versionId || !server.url) return null;
  const [version] = await tx
    .select({ definition: apiConnectorVersions.definition })
    .from(apiConnectorVersions)
    .where(and(eq(apiConnectorVersions.serverId, key.serverId), eq(apiConnectorVersions.id, versionId)));
  const parsed = ApiConnectorDefinition.safeParse(version?.definition);
  if (!parsed.success || new URL(parsed.data.baseUrl).origin !== URL.parse(server.url)?.origin) return null;
  // accountFilter also requires this version when opening or replacing the credential.
  return { ...server, url: parsed.data.baseUrl };
}

/** 07.40: the one bundle kind an account's stored method may hold. */
const METHOD_KINDS: Readonly<Record<ConnectorAccountMethod, StoredBundle["kind"] | null>> = {
  provider: null,
  oauth: "oauth",
  secret: "secret",
  client_credentials: "client_credentials",
};

/** The AAD a credential row was sealed with, from its stored form (07.40 D-05: nothing is ever re-sealed). */
const aadOf = (organizationId: string, row: CredentialRow) =>
  accountAad({
    organizationId,
    serverId: row.serverId,
    id: row.id,
    aadForm: row.aadForm,
    ownerUserId: row.ownerUserId,
    agentId: row.agentId,
  });

// ------------------------------------------------------------------- writes (07.40 D-05: `connector_accounts` only)

/** Writes an account's state on its `connector_accounts` row (every custody, every AAD form). */
async function writeAccount(
  tx: Tx,
  row: { id: string },
  set: CredentialUpdate & { lastUsedAt?: string },
): Promise<void> {
  await tx.update(connectorAccounts).set(set).where(eq(connectorAccounts.id, row.id));
}

/** Deletes an account's `connector_accounts` row (its sealed secret is the caller's to remove). */
async function deleteAccount(tx: Tx, row: { id: string }): Promise<void> {
  await tx.delete(connectorAccounts).where(eq(connectorAccounts.id, row.id));
}

/**
 * Removes one of a member's own accounts with its sealed secret and ends its shares, audited once. The caller holds the
 * row, settles the default and revokes the grant at its issuer.
 */
export async function removeMemberAccount(
  tx: Tx,
  core: Core,
  row: Pick<MemberAccountRow, "id" | "serverId" | "secretId" | "userId">,
  how: { method: "provider"; replacedBy?: string } | { revoked: boolean },
): Promise<void> {
  await deleteAccount(tx, row);
  if (row.secretId) await core.secrets.remove(tx, row.secretId);
  const shares = await tx
    .update(memberAccountShares)
    .set({ revokedAt: new Date().toISOString() })
    .where(
      and(
        eq(memberAccountShares.userId, row.userId),
        eq(memberAccountShares.resourceKind, "connector"),
        eq(memberAccountShares.resourceId, row.id),
        isNull(memberAccountShares.revokedAt),
      ),
    )
    .returning({ id: memberAccountShares.id });
  await core.audit.record(tx, {
    action: "method" in how ? "connector.account_disconnected" : "connector.disconnected",
    resourceType: "connector_connection",
    resourceId: row.id,
    metadata: {
      serverId: row.serverId,
      accountId: row.id,
      ...how,
      ...(shares.length > 0 ? { sharesRevoked: shares.length } : {}),
    },
  });
}

/** Makes one of a member's own accounts their default. */
async function makeMemberDefault(tx: Tx, accountId: string): Promise<void> {
  await tx
    .update(connectorAccounts)
    .set({ isDefault: true })
    .where(and(eq(connectorAccounts.id, accountId), eq(connectorAccounts.custody, "member")));
}

// ---------------------------------------------------------------- custody

/**
 * One custody implementation for every key (07.40 D-05): the key names one `connector_accounts` row (`accountFilter`);
 * the server is looked up in the modes of its custody; the AAD and the refresh lock come from the row's stored form
 * (forms 1, 2, 3 and 5 are the strings and Redis keys used before 07.40, so nothing is re-sealed and a rolling deploy
 * never refreshes a rotating token twice); writes go to that row (`writeAccount`).
 */
function storeOf(key: CredentialKey): CredentialStore {
  const custody = keyCustody(key);
  const { organizationId, serverId } = key;
  const userId = "principal" in key ? key.actingUserId : key.userId;
  return {
    tenant: { organizationId, userId },
    serverId,
    aad: (row) => aadOf(organizationId, row),
    kinds: custody === "org" ? (isAccountKey(key) ? SHARED_KINDS : ORG_KINDS) : MEMBER_KINDS,
    lockKey: (row) => accountLockKey(row),
    server: (tx) => credentialServer(tx, key),
    row: (tx, lock) => credentialAccount(tx, key, lock),
    update: (tx, row, set) => writeAccount(tx, row, set),
    audit: (row) =>
      custody === "org"
        ? {
            needsReconnect: "connector.org_needs_reconnect",
            resourceType: row.aadForm === 3 ? "connector_org_connection" : "connector_account",
          }
        : custody === "bot"
          ? { needsReconnect: "connector.bot_needs_reconnect", resourceType: "connector_bot_connection" }
          : { needsReconnect: "connector.needs_reconnect", resourceType: "connector_connection" },
  };
}

async function openBundle(
  tx: Tx,
  core: Core,
  store: CredentialStore,
  row: CredentialRow,
): Promise<StoredBundle | null> {
  if (!row.secretId) return null;
  try {
    const bundle = StoredBundle.parse(
      JSON.parse(await core.secrets.revealSealed(tx, row.secretId, store.aad(row))),
    );
    if (!store.kinds.has(bundle.kind)) {
      const server = await store.server(tx);
      if (!server || !isApiClientCredentials(server, bundle.kind)) return null;
    }
    // 07.40: an account holds only the kind its stored method names.
    return METHOD_KINDS[row.method] === bundle.kind ? bundle : null;
  } catch {
    // A seal that does not open for this principal (AAD), a missing row or a malformed value: fail closed.
    return null;
  }
}

/**
 * The client secret of a confidential client for this connector and issuer (keyed by issuer, MCP spec "MUST NOT
 * reuse"): the pre-registered or dynamically registered client whose id the bundle carries. Undefined for public
 * clients and when the client is gone (the refresh then needs a reconnect).
 */
export async function clientSecretFor(
  tx: Tx,
  core: Core,
  serverId: string,
  issuer: string,
  clientId: string,
): Promise<string | undefined> {
  const [client] = await tx
    .select({ secretId: connectorOAuthClients.clientSecretId })
    .from(connectorOAuthClients)
    .where(
      and(
        eq(connectorOAuthClients.serverId, serverId),
        eq(connectorOAuthClients.issuer, issuer),
        eq(connectorOAuthClients.clientId, clientId),
      ),
    )
    .limit(1);
  if (!client?.secretId) return undefined;
  return core.secrets.reveal(tx, client.secretId).catch(() => undefined);
}

/**
 * Whether a credential may be sent to the server's current URL (07.14 review CR-01): an OAuth or client-credentials
 * token only while its RFC 8707 `resource` covers that URL, a member's key only while the URL is the one it was entered
 * for. A URL changed behind the credential's back (a race with the registry's confirm-and-destroy) is refused.
 */
export function boundTo(server: Pick<ServerRow, "url">, bundle: StoredBundle): boolean {
  if (!server.url) return false;
  if (bundle.kind === "secret") return bundle.serverUrl === undefined || bundle.serverUrl === server.url;
  return resourceCovers(bundle.resource, server.url);
}

/** An API key follows an explicitly approved same-origin pin. Tokens retain their resource constraint. */
function boundToTarget(server: ServerRow, bundle: StoredBundle): boolean {
  if (isApiConnector(server.transport) && bundle.kind === "secret") {
    return (
      !!bundle.serverUrl && !!server.url && URL.parse(bundle.serverUrl)?.origin === new URL(server.url).origin
    );
  }
  return boundTo(server, bundle);
}

/** The terminal code of a credential whose server URL changed since it was stored (maps to `provider_changed`). */
const URL_CHANGED = "url_changed";

function headerFor(server: ServerRow, bundle: StoredBundle): AccessToken {
  const url = server.url ?? "";
  if (bundle.kind === "oauth") {
    const headerValue = `Bearer ${bundle.accessToken}`;
    return {
      ok: true,
      headerName: "Authorization",
      headerValue,
      secretParts: [bundle.accessToken, headerValue],
      url,
    };
  }
  if (bundle.kind === "client_credentials") {
    // Never granted (not a state a save leaves): fail closed.
    if (!bundle.accessToken) return { ok: false, reason: "needs_reconnect" };
    const headerValue = `Bearer ${bundle.accessToken}`;
    // The client secret too: a server that echoes it back is redacted like the token.
    return {
      ok: true,
      headerName: "Authorization",
      headerValue,
      secretParts: [bundle.accessToken, headerValue, bundle.clientSecret],
      url,
    };
  }
  const headerValue = `${server.memberHeaderPrefix ?? ""}${bundle.value}`;
  return {
    ok: true,
    headerName: server.memberHeaderName ?? "Authorization",
    headerValue,
    secretParts: [...new Set([bundle.value, headerValue])],
    url,
  };
}

/**
 * How long before expiry a token is renewed (07.14 review WR-04): 60 s, or half the token's lifetime when that is
 * shorter. A token that lives 60 s or less is then reused for its first half by every caller (and by the waiters of a
 * serialized refresh, which re-read the token just minted), instead of never being fresh: one grant per call, and one
 * spent rotation per call for a rotating refresh token. Without `issuedAt` (bundles stored before it) the fixed 60 s
 * window applies.
 */
export function refreshWindowMs(expiresAt: number, issuedAt: number | undefined): number {
  if (issuedAt === undefined) return REFRESH_WINDOW_MS;
  return Math.min(REFRESH_WINDOW_MS, Math.max(0, (expiresAt - issuedAt) / 2));
}

/**
 * Usable as is: an OAuth token without an expiry or expiring after the window, a client-credentials token expiring
 * after the window (one expiring within it, its boundary included, is re-granted first; 07.14 D-07, WR-04).
 */
function fresh(b: OAuthBundle | ClientCredentialsBundle): boolean {
  if (b.kind === "oauth" && b.expiresAt === null) return true;
  if (b.accessToken === undefined || b.expiresAt === undefined || b.expiresAt === null) return false;
  return b.expiresAt - Date.now() > refreshWindowMs(b.expiresAt, b.issuedAt);
}

// ---------------------------------------------------------------- storing

/**
 * Seals a bundle in place: a reconnect re-seals the existing secret (`replaceSealed`: same id), so no stale credential
 * is left behind; a secret that no longer opens is replaced by a new one.
 */
async function sealInPlace(
  tx: Tx,
  core: Core,
  p: { previousSecretId: string | null; serverId: string; value: string; aad: string; name: string },
): Promise<string> {
  if (p.previousSecretId) {
    try {
      await core.secrets.replaceSealed(tx, p.previousSecretId, p.value, p.aad);
      return p.previousSecretId;
    } catch {
      // Seal a new one below.
    }
  }
  return core.secrets.putSealed(tx, {
    name: p.name,
    kind: "connector_credential",
    provider: p.serverId,
    value: p.value,
    aad: p.aad,
  });
}

export type MemberConnectionTarget =
  | { mode: "new"; label: string }
  | { mode: "reconnect"; connectionId: string };

/**
 * A member's own accounts of a connector, oldest first (07.40 D-05: custody `member` rows of `connector_accounts`; RLS:
 * owner only). Locked, the per (member, server) advisory lock serializes adds, then the accounts are locked.
 */
export async function memberAccounts(
  tx: Tx,
  userId: string,
  serverId: string,
  lock = false,
): Promise<MemberAccountRow[]> {
  const where = and(
    eq(connectorAccounts.custody, "member"),
    eq(connectorAccounts.ownerUserId, userId),
    eq(connectorAccounts.serverId, serverId),
    holdsCredential(),
  );
  const q = () =>
    tx
      .select()
      .from(connectorAccounts)
      .where(where)
      .orderBy(asc(connectorAccounts.createdAt), asc(connectorAccounts.id));
  if (lock) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`connector-accounts:${userId}:${serverId}`},0))`,
    );
  }
  const rows = lock ? await q().for("update") : await q();
  return rows.flatMap((row) => asMember(row) ?? []);
}
export const missingAccount = () => notFound("Account not found", "account_not_found");
export function checkAccountLabel(
  rows: ReadonlyArray<{ id: string; label: string }>,
  label: string,
  exceptId?: string,
) {
  const key = connectorLabelKey(label);
  if (rows.some((row) => row.id !== exceptId && connectorLabelKey(row.label) === key))
    throw conflict("That account name is taken", "account_label_taken");
  if (!exceptId && rows.length >= CONNECTOR_ACCOUNTS_MAX) throw accountCapReached();
  return key;
}
/**
 * Whether one more sign-in of the person's own can be saved (ADR-0191): asked before they are sent to a provider, so
 * nobody signs in for nothing. `checkAccountLabel` still decides when it is saved. At the cap only a sign-in that can
 * take the place of an account goes on: at a hosted provider, one that stopped working (which mailbox comes back is
 * known only afterwards); elsewhere the default when no name was given, or the named one that stopped working.
 */
export function roomForOwnAccount(
  rows: ReadonlyArray<Pick<MemberAccountRow, "method" | "status" | "labelKey" | "isDefault">>,
  p: { label: string | null; hosted: boolean },
): boolean {
  if (rows.length < CONNECTOR_ACCOUNTS_MAX) return true;
  const stopped = rows.filter((row) => row.status === "needs_reconnect");
  if (p.hosted) return stopped.some((row) => row.method === "provider");
  if (p.label === null) return rows.some((row) => row.isDefault);
  const key = connectorLabelKey(p.label);
  return stopped.some((row) => row.labelKey === key);
}
export const accountCapReached = () =>
  conflict("Remove an account before adding another", "connector_account_cap");
/**
 * Seals the bundle and upserts the member's own account (07.40 D-05: custody `member`, audience `owner`, AAD form 2,
 * written to `connector_accounts` only): `connected`, `last_error` null, re-sealing in place. A new account takes the
 * given label (else the provider's, else "Account 1"), is the default when it is the member's first, and counts
 * against the five-account cap; a reconnect keeps its id, label and default and starts a new connection epoch
 * (`connected_at`, `authorization_id`): it can be another provider identity, so consents bound to the earlier epoch end
 * (07.40 review HI-01). The account keeps its place in the list (ordered by `created_at`).
 */
export async function storeConnection(
  tx: Tx,
  core: Core,
  p: {
    userId: string;
    serverId: string;
    bundle: StoredBundle;
    account?: MemberConnectionTarget;
    apiVersionId?: string;
  },
): Promise<MemberAccountRow> {
  const { organizationId } = tenantOf(tx);
  await checkMemberKind(tx, p);
  const account = p.account;
  const rows = await memberAccounts(tx, p.userId, p.serverId, true);
  const previous =
    account?.mode === "new"
      ? undefined
      : account?.mode === "reconnect"
        ? rows.find((r) => r.id === account.connectionId)
        : rows.find((r) => r.isDefault);
  if (account?.mode === "reconnect" && !previous) throw missingAccount();
  const discovered = ConnectorAccountLabel.safeParse(
    p.bundle.kind === "oauth" ? p.bundle.accountLabel : null,
  );
  const label =
    previous?.label ??
    (account?.mode === "new" ? account.label : discovered.success ? discovered.data : "Account 1");
  const labelKey = checkAccountLabel(rows, label, previous?.id);
  const id = previous?.id ?? randomUUID();
  // Mutable provider metadata and the account's display label never form part of the AAD.
  // Upgrading a legacy row waits for a new credential. Reads and automatic refresh keep its old form.
  const secretId = await sealInPlace(tx, core, {
    previousSecretId: previous?.secretId ?? null,
    serverId: p.serverId,
    value: JSON.stringify(StoredBundle.parse(p.bundle)),
    aad: connectionAad(organizationId, p.userId, p.serverId, id),
    name: "Connector sign-in",
  });
  const now = new Date().toISOString();
  const oauth = p.bundle.kind === "secret" ? null : p.bundle;
  const values = {
    method: p.bundle.kind,
    ...(p.apiVersionId ? { apiVersionId: p.apiVersionId } : {}),
    tokenEndpoint: oauth?.kind === "client_credentials" ? oauth.tokenEndpoint : null,
    // A reconnect can be a different provider account. Renames, default changes and token refresh do not rotate this.
    authorizationId: randomUUID(),
    aadForm: CONNECTOR_ACCOUNT_AAD_FORMS.member,
    status: "connected" as const,
    secretId,
    issuer: oauth?.issuer ?? null,
    clientId: oauth?.clientId ?? null,
    scopes: oauth?.scopes ?? [],
    accountLabel: oauth?.kind === "oauth" ? oauth.accountLabel : null,
    accessExpiresAt: oauth?.expiresAt ? new Date(oauth.expiresAt).toISOString() : null,
    lastError: null,
    connectedAt: now,
    updatedAt: now,
  };
  const [row] = previous
    ? await tx
        .update(connectorAccounts)
        .set(values)
        .where(and(eq(connectorAccounts.id, id), eq(connectorAccounts.custody, "member")))
        .returning()
    : await tx
        .insert(connectorAccounts)
        .values({
          id,
          organizationId,
          serverId: p.serverId,
          custody: "member",
          audienceKind: "owner",
          ownerUserId: p.userId,
          label,
          labelKey,
          isDefault: rows.length === 0,
          createdBy: p.userId,
          createdAt: now,
          ...values,
        })
        .returning();
  const member = asMember(row);
  if (!member) throw new Error("connection upsert returned no row");
  return member;
}

/**
 * A display name for a new account (07.40 D-01): the provider's name with control and format characters removed, at
 * most 60 characters, else `fallback`; then the first of it, `fallback`, `fallback 2`, … not yet taken among `taken`
 * label keys. The same rule the earlier tables' mirror applied, so an account keeps the name it would have had.
 */
export function freeLabel(
  raw: string | null,
  fallback: string,
  taken: ReadonlySet<string>,
): { label: string; labelKey: string } {
  let name = Array.from((raw ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim())
    .slice(0, 60)
    .join("");
  if (name.length > 60) name = Array.from(name).slice(0, 30).join("");
  const parsed = ConnectorAccountLabel.safeParse(name);
  let label = parsed.success ? parsed.data : fallback;
  for (let n = 1; taken.has(connectorLabelKey(label)); n++) label = n === 1 ? fallback : `${fallback} ${n}`;
  return { label, labelKey: connectorLabelKey(label) };
}

/**
 * Seals the organization's bundle and upserts the server's organization connection (07.14 D-06; 07.40 D-05: custody
 * `org`, audience `company`, written to `connector_accounts` only): the account Settings shows (`primaryOrgAccount`,
 * re-sealed under its own AAD form), else a new one sealed per server (AAD form 3). A first sign-in
 * names it after the provider's account, else the first free "Company", "Company 2", … among the server's shared
 * accounts; a reconnect re-seals in place and replaces only its credential fields (method, state, issuer, client,
 * scopes, provider label, expiry, `connected_at`), keeping its id, label, audience and creator. The caller holds the
 * server row lock (`orgAccountServer(tx, id, true)`), so concurrent stores for a server are serialized: the last one
 * wins, with the same secret id.
 */
export async function storeOrgConnection(
  tx: Tx,
  core: Core,
  p: {
    serverId: string;
    connectedBy: string;
    bundle: StoredBundle;
    /** Client credentials: the scopes the token was granted (the row shows them), else the bundle's. */
    grantedScopes?: string[];
  },
): Promise<AccountRow> {
  const { organizationId } = tenantOf(tx);
  if (!ORG_KINDS.has(p.bundle.kind)) throw new Error("not an organization credential");
  // 07.40 review MD-02: the account the settings page shows (form 3, else the oldest company-wide shared account),
  // re-sealed in place under its own AAD form; a new one only when the server has neither.
  const previous = await primaryOrgAccount(tx, p.serverId, true);
  const secretId = await sealInPlace(tx, core, {
    previousSecretId: previous?.secretId ?? null,
    serverId: p.serverId,
    value: JSON.stringify(StoredBundle.parse(p.bundle)),
    aad: previous ? aadOf(organizationId, previous) : orgConnectionAad(organizationId, p.serverId),
    name: "Organization connector sign-in",
  });
  const now = new Date().toISOString();
  const b = p.bundle;
  const cc = b.kind === "client_credentials" ? b : null;
  const oauth = b.kind === "oauth" ? b : null;
  const expiresAt = cc?.expiresAt ?? oauth?.expiresAt ?? null;
  const values = {
    method: cc ? ("client_credentials" as const) : ("oauth" as const),
    status: "connected" as const,
    secretId,
    issuer: cc?.issuer ?? oauth?.issuer ?? null,
    clientId: cc?.clientId ?? oauth?.clientId ?? null,
    // Client credentials: the endpoint in use (discovered or admin-entered), shown to admins; never the secret.
    tokenEndpoint: cc?.tokenEndpoint ?? null,
    scopes: p.grantedScopes ?? oauth?.scopes ?? [],
    accountLabel: oauth?.accountLabel ?? null,
    accessExpiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    lastError: null,
    connectedAt: now,
    updatedAt: now,
  };
  if (previous) {
    const [row] = await tx
      .update(connectorAccounts)
      .set(values)
      .where(eq(connectorAccounts.id, previous.id))
      .returning();
    if (!row) throw new Error("organization account update returned no row");
    return row;
  }
  const taken = await tx
    .select({ labelKey: connectorAccounts.labelKey })
    .from(connectorAccounts)
    .where(and(eq(connectorAccounts.serverId, p.serverId), eq(connectorAccounts.custody, "org")));
  const [row] = await tx
    .insert(connectorAccounts)
    .values({
      organizationId,
      serverId: p.serverId,
      custody: "org",
      audienceKind: "company",
      aadForm: CONNECTOR_ACCOUNT_AAD_FORMS.orgLegacy,
      ...freeLabel(values.accountLabel, "Company", new Set(taken.map((t) => t.labelKey))),
      createdBy: p.connectedBy,
      createdAt: now,
      ...values,
    })
    .returning();
  if (!row) throw new Error("organization account insert returned no row");
  return row;
}

/**
 * Seals a bot's fixed account (07.26 D-29) and upserts its one account for (bot, server) (07.40 D-05: custody `bot`,
 * AAD form 5, written to `connector_accounts` only): `connected`, `last_error` null, set up by `connectedBy` (its
 * `created_by`, the person a refusal names), connected as the provider's label when it gave one (`account_label`),
 * re-sealing in place. A new account is named after that label, else "Bot account"; a `pending` choice becomes the
 * connection with its id and name. The caller decided D-30 and holds the server row (`perMemberServer(tx, id, true)`),
 * so a concurrent mode or URL change waits.
 */
export async function storeBotConnection(
  tx: Tx,
  core: Core,
  p: {
    agentId: string;
    serverId: string;
    bundle: StoredBundle;
    connectedBy: string;
    connectedAs: string | null;
    apiVersionId?: string;
    /**
     * 07.41-25 security review: a chat `connect` card's seal. The card was posted only while the bot held no credential
     * on the server and never says it replaces one, so a credential found here under the row lock (`connected` or
     * `needs_reconnect`, set on the bot's page since) is never overwritten: `BotAccountChangedError`. A `pending` choice
     * holds none and is filled as before.
     */
    onlyNew?: boolean;
  },
): Promise<BotAccountRow> {
  const { organizationId } = tenantOf(tx);
  await checkMemberKind(tx, p);
  const previous = await anyBotAccount(tx, p.agentId, p.serverId, true);
  if (p.onlyNew && previous && previous.status !== "pending") throw new BotAccountChangedError();
  const secretId = await sealInPlace(tx, core, {
    previousSecretId: previous?.secretId ?? null,
    serverId: p.serverId,
    value: JSON.stringify(StoredBundle.parse(p.bundle)),
    aad: botConnectionAad(organizationId, p.agentId, p.serverId),
    name: "Connector sign-in (bot)",
  });
  const now = new Date().toISOString();
  const oauth = p.bundle.kind === "secret" ? null : p.bundle;
  const values = {
    method: p.bundle.kind,
    ...(p.apiVersionId ? { apiVersionId: p.apiVersionId } : {}),
    tokenEndpoint: oauth?.kind === "client_credentials" ? oauth.tokenEndpoint : null,
    status: "connected" as const,
    secretId,
    createdBy: p.connectedBy,
    accountLabel: p.connectedAs ? p.connectedAs.slice(0, 120) : null,
    issuer: oauth?.issuer ?? null,
    clientId: oauth?.clientId ?? null,
    scopes: oauth?.scopes ?? [],
    accessExpiresAt: oauth?.expiresAt ? new Date(oauth.expiresAt).toISOString() : null,
    lastError: null,
    connectedAt: now,
    updatedAt: now,
  };
  const [row] = previous
    ? await tx.update(connectorAccounts).set(values).where(eq(connectorAccounts.id, previous.id)).returning()
    : await tx
        .insert(connectorAccounts)
        .values({
          organizationId,
          serverId: p.serverId,
          custody: "bot",
          audienceKind: "bot",
          agentId: p.agentId,
          aadForm: CONNECTOR_ACCOUNT_AAD_FORMS.bot,
          ...freeLabel(values.accountLabel, "Bot account", new Set()),
          createdAt: now,
          ...values,
        })
        .returning();
  const bot = asBotAccount(row);
  if (!bot) throw new Error("bot account upsert returned no row");
  return bot;
}

// ---------------------------------------------------------------- reconnect state

/**
 * UI-SPEC R2: why a connection needs reconnecting, from its stored terminal code. One table for both principals: the
 * registry's (`reconnectReasonOfCode`, 07.14-05), which the organization DTO uses too.
 */
export function reconnectReasonOf(lastError: string | null): ConnectorReconnectReason {
  return reconnectReasonOfCode(lastError);
}

/**
 * A credential dropped on a terminal failure, revoked best effort at the issuer that granted it once the transaction
 * that dropped it has committed (WINDOWS #193): never inside a transaction, never at another issuer.
 */
interface DroppedGrant {
  bundle: TokenBundle;
  clientSecret: string | undefined;
}

/**
 * What to revoke for a dropped OAuth bundle: the refresh token (the whole grant) unless the authorization server just
 * refused it (`refreshRefused`), then the access token, which may still be live until it expires. Only at the issuer
 * that granted it (the stored revocation endpoint, checked again by `revokeToken`), and only while its client is still
 * known: a confidential client whose secret is gone cannot authenticate the request, so nothing is sent.
 */
async function droppedGrantOf(
  tx: Tx,
  core: Core,
  row: CredentialRow,
  bundle: StoredBundle | null,
  refreshRefused: boolean,
): Promise<DroppedGrant | null> {
  if (bundle?.kind !== "oauth" || !bundle.revocationEndpoint) return null;
  const clientSecret = await clientSecretFor(tx, core, row.serverId, bundle.issuer, bundle.clientId);
  if (bundle.authMethod !== "none" && clientSecret === undefined) return null;
  const { refreshToken, ...rest } = tokenBundleOf(bundle);
  return {
    bundle: refreshRefused || !refreshToken ? rest : { ...rest, refreshToken },
    clientSecret,
  };
}

/** Best-effort revocation of a dropped grant, outside any transaction; the outcome is logged as a code only. */
async function revokeDropped(core: Core, serverId: string, dropped: DroppedGrant | null): Promise<void> {
  if (!dropped) return;
  const revoked = await revokeToken(egressFor(core.env), dropped.bundle, dropped.clientSecret);
  core.log.info({ serverId, revoked }, "connector grant revoked at its issuer after a terminal failure");
}

/**
 * A client-credentials bundle without its token (07.14 review WR-03): the client, its secret and where the secret may
 * go, kept sealed so a re-grant (or an admin's retry) needs nothing typed again.
 */
const withoutToken = (b: ClientCredentialsBundle): ClientCredentialsBundle => ({
  kind: b.kind,
  clientId: b.clientId,
  clientSecret: b.clientSecret,
  tokenEndpoint: b.tokenEndpoint,
  issuer: b.issuer,
  resource: b.resource,
  revocationEndpoint: b.revocationEndpoint,
  authMethod: b.authMethod,
  scopes: b.scopes,
});

/**
 * Commits `needs_reconnect` with `code` and audits it. The sealed bundle is destroyed, except with `keepClientSecret`
 * for a client-credentials bundle (WR-03: the token endpoint refused a grant, e.g. `invalid_client`), which is re-sealed
 * without its token: nothing is sent while the row needs reconnecting, and the admin's Update credentials can retry
 * with the stored secret (it is still pinned to its issuer, token endpoint and URL).
 */
async function markInTx(
  tx: Tx,
  core: Core,
  store: CredentialStore,
  row: CredentialRow,
  code: string,
  dropped: { bundle: StoredBundle | null; refreshRefused: boolean; keepClientSecret?: boolean },
): Promise<DroppedGrant | null> {
  const lastError = code.slice(0, LAST_ERROR_MAX);
  const revoke = await droppedGrantOf(tx, core, row, dropped.bundle, dropped.refreshRefused);
  if (dropped.keepClientSecret === true && dropped.bundle?.kind === "client_credentials" && row.secretId) {
    await core.secrets.replaceSealed(
      tx,
      row.secretId,
      JSON.stringify(withoutToken(dropped.bundle)),
      store.aad(row),
    );
    await store.update(tx, row, {
      status: "needs_reconnect",
      lastError,
      accessExpiresAt: null,
      updatedAt: new Date().toISOString(),
    });
  } else {
    await store.update(tx, row, {
      status: "needs_reconnect",
      secretId: null,
      lastError,
      updatedAt: new Date().toISOString(),
    });
    // The grant is dead: its sealed bundle goes too (it opened for this principal, so it is theirs).
    if (row.secretId) await core.secrets.remove(tx, row.secretId);
  }
  await core.audit.record(tx, {
    action: store.audit(row).needsReconnect,
    resourceType: store.audit(row).resourceType,
    resourceId: row.id,
    metadata: { serverId: row.serverId, code: lastError, revokeAtIssuer: revoke !== null },
  });
  return revoke;
}

/**
 * What `markNeedsReconnect` did: `needs_reconnect` committed, `token_dropped` (client credentials refused upstream:
 * only the access token went, the connection stays and the next use re-grants; WR-03), or `none` (no connected row).
 */
export type MarkOutcome = "needs_reconnect" | "token_dropped" | "none";

/**
 * Marks the connection `needs_reconnect` with a short code (e.g. `upstream_unauthorized` after a refreshed token
 * still got a 401), in its own committed transaction, and audits it. No-op without a connected row.
 *
 * Client credentials and `upstream_unauthorized` (07.14 review WR-03): the token endpoint has just accepted the
 * client's secret, so a resource server's 401 says nothing against the secret. Only the access token is dropped
 * (re-sealed in place, `last_error` recorded, still `connected`); the next use re-grants once. Any member's call or a
 * watched check can reach this path, so it must never destroy the organization's secret. Only a terminal refusal at
 * the token endpoint (`invalid_client`, …) marks it `needs_reconnect`, and even then the secret stays sealed.
 */
export async function markNeedsReconnect(
  core: Core,
  p: CredentialKey & { code: string },
): Promise<MarkOutcome> {
  const store = storeOf(p);
  const done = await core.db.withTenant(
    store.tenant,
    async (tx): Promise<{ outcome: MarkOutcome; dropped: DroppedGrant | null }> => {
      if (!(await store.server(tx))) return { outcome: "none", dropped: null };
      const row = await store.row(tx, true);
      if (row?.status !== "connected") return { outcome: "none", dropped: null };
      const bundle = await openBundle(tx, core, store, row);
      if (bundle?.kind === "client_credentials" && p.code === "upstream_unauthorized" && row.secretId) {
        await core.secrets.replaceSealed(
          tx,
          row.secretId,
          JSON.stringify(withoutToken(bundle)),
          store.aad(row),
        );
        await store.update(tx, row, {
          lastError: p.code.slice(0, LAST_ERROR_MAX),
          accessExpiresAt: null,
          updatedAt: new Date().toISOString(),
        });
        core.log.warn(
          { serverId: p.serverId, code: p.code },
          "connector token refused upstream; the client-credentials token was dropped",
        );
        return { outcome: "token_dropped", dropped: null };
      }
      // The resource server refused a refreshed token: the grant may still be live at the issuer, so revoke it whole.
      const dropped = await markInTx(tx, core, store, row, p.code, { bundle, refreshRefused: false });
      return { outcome: "needs_reconnect", dropped };
    },
  );
  await revokeDropped(core, p.serverId, done.dropped);
  return done.outcome;
}

// ---------------------------------------------------------------- access tokens and refresh

type Attempt =
  | { kind: "token"; token: AccessToken; dropped?: DroppedGrant | null }
  | { kind: "wait" }
  | { kind: "transient"; code: string };

const refused = (reason: "not_connected" | "needs_reconnect", dropped?: DroppedGrant | null): Attempt => ({
  kind: "token",
  token: { ok: false, reason },
  dropped,
});

/** The MCP URL's origin and `host:port`: the only plain-http origin and private target its OAuth calls may reach. */
function mcpOriginsOf(serverUrl: string): { mcpOrigin: string; sameOrigin: string } | null {
  try {
    const url = new URL(serverUrl);
    return { mcpOrigin: url.origin, sameOrigin: hostPortOf(url) };
  } catch {
    return null;
  }
}

/**
 * A client-credentials re-grant (07.14 D-03, D-07, PD-07), inside `refreshAttempt`'s transaction and only by the
 * holder of the refresh lock: one token request across every API instance. Before each one the issuer pinned at save
 * time is re-discovered (when the bundle has one) and compared: a changed or vanished issuer is `needs_reconnect`
 * (`issuer_changed`) and the secret is sent nowhere; a discovery that fails sends nothing and is transient. The grant
 * uses the stored endpoint, client and auth method, and the server's current scopes (an admin's change applies at the
 * next grant). A terminal refusal (`invalid_client`, `unauthorized_client`, `invalid_scope`, …) is `needs_reconnect`
 * with that code; there is no grant left to revoke at the issuer.
 */
async function regrantInTx(
  tx: Tx,
  core: Core,
  store: CredentialStore,
  server: ServerRow,
  row: CredentialRow,
  bundle: ClientCredentialsBundle,
): Promise<Attempt> {
  const egress = isApiConnector(server.transport) ? apiOAuthEgress(core) : egressFor(core.env);
  // `keepClientSecret`: a refusal at the pinned token endpoint keeps the sealed secret for an admin's retry (WR-03);
  // an issuer change does not (the stored secret may never go to another issuer, so a retry needs it typed again).
  const dead = async (code: string, keepClientSecret = false) => {
    const dropped = await markInTx(tx, core, store, row, code, {
      bundle,
      refreshRefused: true,
      keepClientSecret,
    });
    return refused("needs_reconnect", dropped);
  };
  if (!server.url) return { kind: "transient", code: "discovery_failed" };
  let where = mcpOriginsOf(server.url);
  if (bundle.issuer !== null) {
    let current: TokenEndpointDiscovery;
    try {
      current = await discoverTokenEndpoint(egress, server.url);
    } catch (err) {
      const code = err instanceof ConnectorOAuthError ? err.code : "discovery_failed";
      core.log.warn({ serverId: store.serverId, code }, "connector issuer re-discovery failed");
      return { kind: "transient", code };
    }
    if (current.issuer !== bundle.issuer) {
      core.log.warn({ serverId: store.serverId, code: "issuer_changed" }, "connector issuer changed");
      return dead("issuer_changed");
    }
    where = current;
  }
  if (!where) return { kind: "transient", code: "discovery_failed" };
  const scopes = [...(isApiConnector(server.transport) ? bundle.scopes : (server.oauthScopes ?? []))];
  let token: ClientCredentialsToken;
  try {
    token = await clientCredentialsGrant(egress, {
      tokenEndpoint: bundle.tokenEndpoint,
      issuer: bundle.issuer,
      resource: bundle.resource,
      sameOrigin: where.sameOrigin,
      mcpOrigin: where.mcpOrigin,
      clientId: bundle.clientId,
      clientSecret: bundle.clientSecret,
      scopes,
      authMethods: [bundle.authMethod],
    });
  } catch (err) {
    const e = err instanceof ConnectorOAuthError ? err : null;
    const code = e?.oauthError ?? e?.code ?? "refresh_failed";
    core.log.warn(
      { serverId: store.serverId, code, terminal: !!e?.terminal },
      "connector client-credentials grant failed",
    );
    return e?.terminal ? dead(code, true) : { kind: "transient", code };
  }
  const stored: ClientCredentialsBundle = {
    ...bundle,
    scopes,
    authMethod: token.authMethod,
    accessToken: token.accessToken,
    expiresAt: token.expiresAt,
    refreshedAt: Date.now(),
    issuedAt: Date.now(),
  };
  if (!row.secretId) return refused("needs_reconnect");
  await core.secrets.replaceSealed(tx, row.secretId, JSON.stringify(stored), store.aad(row));
  await store.update(tx, row, {
    accessExpiresAt: new Date(token.expiresAt).toISOString(),
    scopes: token.scopes,
    lastError: null,
    updatedAt: new Date().toISOString(),
  });
  return { kind: "token", token: headerFor(server, stored) };
}

/**
 * One refresh attempt in its OWN transaction (a `needs_reconnect` transition commits even though the caller then
 * fails): lock the row, re-read the bundle (another instance may have refreshed), and only the holder of the Redis lock
 * calls the authorization server.
 */
async function refreshAttempt(
  core: Core,
  store: CredentialStore,
  rowId: string,
  holdsLock: boolean,
  force: { staleToken: string } | null,
): Promise<Attempt> {
  return core.db.withTenant(store.tenant, async (tx) => {
    const server = await store.server(tx);
    if (!server) return refused("not_connected");
    const row = await store.row(tx, true);
    // Gone, or replaced by another connection since the caller read it.
    if (!row || row.id !== rowId) return refused("not_connected");
    if (row.status !== "connected") return refused("needs_reconnect");
    const bundle = await openBundle(tx, core, store, row);
    if (!bundle) return refused("needs_reconnect");
    // Never refreshed, re-granted or sent for a server URL the credential was not granted for (CR-01).
    if (!boundToTarget(server, bundle)) {
      const dropped = await markInTx(tx, core, store, row, URL_CHANGED, { bundle, refreshRefused: false });
      return refused("needs_reconnect", dropped);
    }
    if (bundle.kind === "secret") return { kind: "token", token: headerFor(server, bundle) };
    if (force) {
      // Someone refreshed since the caller's 401, or within the lock window: reuse that token.
      const recent = bundle.refreshedAt !== undefined && Date.now() - bundle.refreshedAt < REFRESH_LOCK_MS;
      // A client-credentials bundle whose token was dropped (WR-03) has nothing to reuse: it is re-granted.
      if (bundle.accessToken !== undefined && (bundle.accessToken !== force.staleToken || recent)) {
        return { kind: "token", token: headerFor(server, bundle) };
      }
    } else if (fresh(bundle)) {
      return { kind: "token", token: headerFor(server, bundle) };
    }
    if (!holdsLock) return { kind: "wait" };
    if (bundle.kind === "client_credentials") return regrantInTx(tx, core, store, server, row, bundle);
    if (!bundle.refreshToken) {
      const dropped = await markInTx(tx, core, store, row, "expired_no_refresh", {
        bundle,
        refreshRefused: false,
      });
      return refused("needs_reconnect", dropped);
    }

    const egress = isApiConnector(server.transport) ? apiOAuthEgress(core) : egressFor(core.env);
    // The issuer may have changed since the grant (Pitfall 3): never send its credentials to another one.
    if (server.url && !isApiConnector(server.transport)) {
      const current = await discover(egress, server.url).catch(() => null);
      if (current && current.issuer !== bundle.issuer) {
        core.log.warn({ serverId: store.serverId, code: "issuer_changed" }, "connector issuer changed");
        // Revoked at the OLD issuer that granted it (its stored revocation endpoint), never sent to the new one.
        const dropped = await markInTx(tx, core, store, row, "issuer_changed", {
          bundle,
          refreshRefused: false,
        });
        return refused("needs_reconnect", dropped);
      }
    }
    const clientSecret = await clientSecretFor(tx, core, store.serverId, bundle.issuer, bundle.clientId);
    let next: TokenBundle;
    try {
      next = await refreshTokens(egress, tokenBundleOf(bundle), clientSecret);
    } catch (err) {
      const e = err instanceof ConnectorOAuthError ? err : null;
      const code = e?.oauthError ?? e?.code ?? "refresh_failed";
      core.log.warn(
        { serverId: store.serverId, code, terminal: !!e?.terminal },
        "connector token refresh failed",
      );
      if (e?.terminal) {
        const dropped = await markInTx(tx, core, store, row, code, { bundle, refreshRefused: true });
        return refused("needs_reconnect", dropped);
      }
      return { kind: "transient", code };
    }
    const stored: OAuthBundle = { ...oauthBundleOf(next), refreshedAt: Date.now() };
    if (!row.secretId) return refused("needs_reconnect");
    await core.secrets.replaceSealed(tx, row.secretId, JSON.stringify(stored), store.aad(row));
    await store.update(tx, row, {
      accessExpiresAt: stored.expiresAt ? new Date(stored.expiresAt).toISOString() : null,
      scopes: stored.scopes,
      lastError: null,
      updatedAt: new Date().toISOString(),
    });
    return { kind: "token", token: headerFor(server, stored) };
  });
}

/**
 * Serialized refresh (Pitfall 2): exactly one caller across every API instance spends the refresh token. A caller
 * without the Redis lock never refreshes; it re-reads under the row lock until the new token is there.
 */
async function refreshSerialized(
  core: Core,
  store: CredentialStore,
  row: CredentialRow,
  force: { staleToken: string } | null,
): Promise<AccessToken> {
  const redis = core.bus.pub;
  const rowId = row.id;
  const lock = store.lockKey(row);
  const me = randomUUID();
  const deadline = Date.now() + REFRESH_WAIT_MS;
  for (;;) {
    const holdsLock =
      (await redis
        .set(lock, me, { condition: "NX", expiration: { type: "PX", value: REFRESH_LOCK_MS } })
        .catch(() => null)) === "OK";
    let outcome: Attempt;
    try {
      outcome = await refreshAttempt(core, store, rowId, holdsLock, force);
    } finally {
      if (holdsLock) await redis.eval(RELEASE_LOCK, { keys: [lock], arguments: [me] }).catch(() => 0);
    }
    switch (outcome.kind) {
      case "token":
        // After the attempt's transaction committed (and the lock is released): best effort, never blocks a retry.
        await revokeDropped(core, store.serverId, outcome.dropped ?? null);
        return outcome.token;
      case "transient":
        throw new ConnectorTokenUnavailableError(outcome.code);
      case "wait":
        if (Date.now() > deadline) throw new ConnectorTokenUnavailableError("refresh_timeout");
        await new Promise((r) => setTimeout(r, REFRESH_POLL_MS));
    }
  }
}

/**
 * The principal's connection and opened bundle, read in one tenant transaction (no refresh). A credential that is not
 * bound to the server's current URL (CR-01) is dropped there and then (`needs_reconnect`, `url_changed`, re-checked
 * under the row lock) and its grant is revoked at its issuer after the commit: it is never sent.
 */
async function current(
  core: Core,
  store: CredentialStore,
): Promise<
  | { kind: "refused"; reason: "not_connected" | "needs_reconnect" }
  | { kind: "provider"; ref: ProviderAccountRef }
  | { kind: "ready"; server: ServerRow; row: CredentialRow; bundle: StoredBundle }
> {
  let dropped: DroppedGrant | null = null;
  const out = await core.db.withTenant(
    store.tenant,
    async (
      tx,
    ): Promise<
      | { kind: "refused"; reason: "not_connected" | "needs_reconnect" }
      | { kind: "provider"; ref: ProviderAccountRef }
      | { kind: "ready"; server: ServerRow; row: CredentialRow; bundle: StoredBundle }
    > => {
      const server = await store.server(tx);
      if (!server) return { kind: "refused", reason: "not_connected" };
      const row = await store.row(tx);
      if (!row) return { kind: "refused", reason: "not_connected" };
      if (row.status !== "connected") return { kind: "refused", reason: "needs_reconnect" };
      if (isProviderHostedMode(server.authMode)) {
        if (
          row.method !== "provider" ||
          !row.providerExternalId ||
          !server.providerToolkit ||
          !server.connectionProvider ||
          server.url !== core.env.composioBaseUrl
        )
          return { kind: "refused", reason: "needs_reconnect" };
        return {
          kind: "provider",
          ref: {
            provider: server.connectionProvider,
            accountId: row.id,
            externalAccountId: row.providerExternalId,
            toolkit: server.providerToolkit,
          },
        };
      }
      const bundle = await openBundle(tx, core, store, row);
      if (!bundle) return { kind: "refused", reason: "needs_reconnect" };
      if (!boundToTarget(server, bundle)) {
        // Re-read under the row lock: drop only the credential that is still unbound (a reconnect may have landed).
        const locked = await store.row(tx, true);
        if (locked?.id === row.id && locked.status === "connected") {
          const lockedBundle = await openBundle(tx, core, store, locked);
          if (lockedBundle && !boundToTarget(server, lockedBundle)) {
            dropped = await markInTx(tx, core, store, locked, URL_CHANGED, {
              bundle: lockedBundle,
              refreshRefused: false,
            });
          }
        }
        return { kind: "refused", reason: "needs_reconnect" };
      }
      return { kind: "ready", server, row, bundle };
    },
  );
  await revokeDropped(core, store.serverId, dropped);
  return out;
}

/**
 * The header the connector proxy sends for this credential (07.4-11/12; the organization's since 07.14): the
 * member's key, or the access token refreshed first when it expires within a minute (serialized). Missing →
 * `not_connected`; a dead grant, an issuer change or a credential that does not open for this principal →
 * `needs_reconnect`; an authorization server outage → `ConnectorTokenUnavailableError` (nothing cleared). Never log
 * or return the result to a client.
 */
export async function accessTokenFor(core: Core, p: CredentialKey): Promise<AccessToken> {
  const store = storeOf(p);
  const c = await current(core, store);
  if (c.kind === "provider") return providerToken(core, store.tenant, c.ref, false);
  if (c.kind === "refused") return { ok: false, reason: c.reason };
  if (c.bundle.kind === "secret" || fresh(c.bundle)) return headerFor(c.server, c.bundle);
  return refreshSerialized(core, store, c.row, null);
}

/**
 * After an upstream 401 on a token that still looked valid: one refresh, shared by every caller that saw the same
 * token (a second forced refresh within the lock window reuses the result). A key has nothing to refresh: the same
 * header comes back, and the caller marks `needs_reconnect` (`upstream_unauthorized`) if it is refused again.
 */
export async function forceRefresh(core: Core, p: CredentialKey): Promise<AccessToken> {
  const store = storeOf(p);
  const c = await current(core, store);
  if (c.kind === "provider") return providerToken(core, store.tenant, c.ref, true);
  if (c.kind === "refused") return { ok: false, reason: c.reason };
  if (c.bundle.kind === "secret") return headerFor(c.server, c.bundle);
  return refreshSerialized(core, store, c.row, { staleToken: c.bundle.accessToken ?? "" });
}

// ---------------------------------------------------------------- statuses, use and disconnect

/** The member's connection status per connector id (no row = `not_connected`). */
export async function connectionStatusFor(
  tx: Tx,
  userId: string,
  serverIds: string[],
): Promise<Map<string, ConnectionStatus>> {
  const out = new Map<string, ConnectionStatus>(serverIds.map((id) => [id, "not_connected"]));
  if (serverIds.length === 0) return out;
  const rows = await tx
    .select()
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.custody, "member"),
        eq(connectorAccounts.ownerUserId, userId),
        inArray(connectorAccounts.serverId, serverIds),
        eq(connectorAccounts.isDefault, true),
        holdsCredential(),
      ),
    );
  for (const r of rows) {
    const row = asMember(r);
    if (row) out.set(row.serverId, row.status);
  }
  return out;
}

/**
 * The status of the credential a key names (no row = `not_connected`): the member's own row for a member key
 * (`connectionStatusFor`), the server's organization row for an organization key, only while the server is an
 * organization-account one of the tx's organization (RLS).
 */
export async function credentialStatusFor(tx: Tx, key: CredentialKey): Promise<ConnectionStatus> {
  return (await credentialReference(tx, key))?.status ?? "not_connected";
}

/** Resolve status and opaque identity from the same principal and row. No
 * tokens, names, endpoint addresses or caller-selected account IDs leave. */
export async function credentialReference(tx: Tx, key: CredentialKey) {
  const serverId = key.serverId;
  const custody = keyCustody(key);
  // A member's own key reads its row whatever the server's mode, as before 07.40. Every other key counts only while the
  // server is still in its custody's modes (a bot's `pending` choice and a server that left the member modes are no
  // credential, 07.26 D-31).
  if (!("principal" in key)) {
    const row = await credentialAccount(tx, key);
    return row ? { id: row.id, status: row.status, serverId, kind: "member" as const } : null;
  }
  if (!(await custodyServer(tx, key))) return null;
  const row = await credentialAccount(tx, key);
  if (!row) return null;
  const kind = custody === "org" ? ("organization" as const) : custody;
  return { id: row.id, serverId, status: row.status, kind };
}

/** Stamps `last_used_at` on the credential a key names (the connector proxy, after a call). */
export async function touchCredential(tx: Tx, key: CredentialKey): Promise<void> {
  const row = await credentialAccount(tx, key);
  if (row) await writeAccount(tx, row, { lastUsedAt: new Date().toISOString() });
}

/** Stamps `last_used_at` on the member's connection (the connector proxy, after a call). */
export async function touchConnection(
  tx: Tx,
  p: { userId: string; serverId: string; connectionId?: string },
): Promise<void> {
  const row = await ownConnection(tx, p.userId, p.serverId, false, p.connectionId);
  if (row) await writeAccount(tx, row, { lastUsedAt: new Date().toISOString() });
}

/**
 * Disconnect (CONN-02): revoke the refresh token (else the access token) at the authorization server, best effort and
 * outside any transaction, with the confidential client's secret; then delete the sealed secret and the row, revoke the
 * member's active shares of this connector and audit `connector.disconnected`. Only the member's own row is ever
 * touched; null when they had none.
 */
export async function disconnect(
  core: Core,
  p: ConnectionKey,
): Promise<{ revoked: boolean; defaultAccountId: string | null } | null> {
  const ctx = { organizationId: p.organizationId, userId: p.userId };
  const store = storeOf(p);
  const found = await core.db.withTenant(ctx, async (tx) => {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, p.serverId));
    if (!server || (!isPerMemberMode(server.authMode) && !isProviderHostedMode(server.authMode))) return null;
    const row = await ownConnection(tx, p.userId, p.serverId, false, p.connectionId);
    if (!row) return null;
    const bundle = await openBundle(tx, core, store, row);
    const clientSecret =
      bundle?.kind === "oauth"
        ? await clientSecretFor(tx, core, p.serverId, bundle.issuer, bundle.clientId)
        : undefined;
    const ref =
      row.method === "provider" &&
      row.providerExternalId &&
      server.connectionProvider &&
      server.providerToolkit
        ? {
            accountId: row.id,
            externalAccountId: row.providerExternalId,
            provider: server.connectionProvider,
            toolkit: server.providerToolkit,
          }
        : null;
    return { bundle, clientSecret, id: row.id, updatedAt: row.updatedAt, ref };
  });
  if (!found) return null;
  const revoked =
    found.bundle?.kind === "oauth"
      ? await revokeToken(egressFor(core.env), tokenBundleOf(found.bundle), found.clientSecret)
      : false;
  const removed = await core.db.withTenant(ctx, async (tx) => {
    const rows = await memberAccounts(tx, p.userId, p.serverId, true);
    const row = rows.find((r) => r.id === found.id);
    if (row && row.updatedAt !== found.updatedAt)
      throw conflict("This account changed. Try again.", "connection_changed");
    if (!row) return null;
    await removeMemberAccount(tx, core, row, found.ref ? { method: "provider" } : { revoked });
    const next = rows.find((r) => r.id !== row.id && (row.isDefault || r.isDefault));
    if (row.isDefault && next) await makeMemberDefault(tx, next.id);
    return { revoked, defaultAccountId: next?.id ?? null };
  });
  if (removed && found.ref) removed.revoked = await revokeProviderAccount(core, ctx, p.serverId, found.ref);
  return removed;
}

/** The local removal has committed. Record the provider's separate outcome without any external identifiers. */
export async function revokeProviderAccount(
  core: Core,
  ctx: ProviderContext,
  serverId: string,
  ref: ProviderAccountRef,
): Promise<boolean> {
  const provider = connectionProviderFor(core);
  const enabled = provider && (await core.db.withTenant(ctx, (tx) => providerState(tx, core))) === "on";
  const outcome =
    provider && enabled
      ? await provider.revoke(ctx, ref).then(
          () => "revoked" as const,
          () => "failed" as const,
        )
      : "unavailable";
  await core.db.withTenant(ctx, (tx) =>
    core.audit.record(tx, {
      action: "connector.provider_revocation",
      resourceType: "connector_account",
      resourceId: ref.accountId,
      result: outcome === "revoked" ? "success" : "error",
      metadata: { serverId, accountId: ref.accountId, outcome },
    }),
  );
  return outcome === "revoked";
}

/** How many times Disconnect re-reads and revokes a connection that changed under it before answering 409. */
const DISCONNECT_ATTEMPTS = 3;

/**
 * The admin's Disconnect of the organization's account (07.14 D-08), mirroring `disconnect`: the bundle and the
 * confidential client's secret are read in one tenant transaction, the grant is revoked at the authorization server
 * outside any transaction (RFC 7009, best effort: the refresh token, else the access token), then the row and its
 * sealed secret are deleted and the disconnect is audited (`reason: admin`, `revoked`) in a second one.
 *
 * The second transaction holds the server row and the connection row (the locks every store and refresh takes) and
 * deletes only the version that was revoked (review WR-02): a reconnect, a client-credentials save or a refresh that
 * committed while the revocation was in flight re-sealed the bundle in place, so the new grant is read and revoked in
 * turn before anything is deleted, and `revoked` describes the grant that is deleted. After `DISCONNECT_ATTEMPTS`
 * changes in a row it answers 409 `org_connection_changed` and deletes nothing.
 * Null when the server has no organization connection (nothing is sent then).
 *
 * The account is pinned (security review, TOCTOU): the one `p.accountId` names, else the one Settings shows when the
 * first read runs; every later read and the delete lock exactly that id. When it is gone the answer is null, never
 * another account that has become the one shown meanwhile; `changed` means the same account holds a new credential.
 */
export async function disconnectOrg(
  core: Core,
  p: { organizationId: string; serverId: string; actingUserId: string; accountId?: string },
): Promise<{ revoked: boolean } | null> {
  const key: OrgConnectionKey = { ...p, principal: "organization" };
  const store = storeOf(key);
  const sameVersion = (
    a: Pick<AccountRow, "id" | "secretId" | "updatedAt">,
    b: Pick<AccountRow, "id" | "secretId" | "updatedAt">,
  ) => a.id === b.id && a.secretId === b.secretId && a.updatedAt === b.updatedAt;
  let target = p.accountId;
  for (let attempt = 0; attempt < DISCONNECT_ATTEMPTS; attempt++) {
    const found = await core.db.withTenant(store.tenant, async (tx) => {
      if (!(await store.server(tx))) return null;
      const row = await primaryOrgAccount(tx, p.serverId, false, target);
      if (!row) return null;
      target = row.id;
      const version = { id: row.id, secretId: row.secretId, updatedAt: row.updatedAt };
      const bundle = await openBundle(tx, core, store, row);
      if (bundle?.kind === "client_credentials") {
        // Client credentials: the access token is the whole grant; the client's own secret authenticates the revocation.
        return { version, revoke: ccRevocationOf(bundle), clientSecret: bundle.clientSecret };
      }
      if (bundle?.kind !== "oauth") return { version, revoke: null, clientSecret: undefined };
      return {
        version,
        revoke: tokenBundleOf(bundle),
        clientSecret: await clientSecretFor(tx, core, p.serverId, bundle.issuer, bundle.clientId),
      };
    });
    if (!found) return null;
    const revoked = found.revoke
      ? await revokeToken(egressFor(core.env), found.revoke, found.clientSecret)
      : false;
    const done = await core.db.withTenant(store.tenant, async (tx) => {
      // The server row first, as the store paths take it, then the connection row, as refreshes take it.
      if (!(await orgAccountServer(tx, p.serverId, true))) return null;
      const row = await primaryOrgAccount(tx, p.serverId, true, found.version.id);
      if (!row) return null;
      if (!sameVersion(row, found.version)) return "changed" as const;
      await deleteAccount(tx, row);
      if (row.secretId) await core.secrets.remove(tx, row.secretId);
      await core.audit.record(tx, {
        action: "connector.org_disconnected",
        resourceType: "connector_org_connection",
        resourceId: row.id,
        metadata: { serverId: p.serverId, method: row.method, revoked, reason: "admin" },
      });
      return { revoked };
    });
    if (done !== "changed") return done;
    core.log.info({ serverId: p.serverId, attempt }, "organization connection changed during Disconnect");
  }
  throw new HttpError(
    409,
    "org_connection_changed",
    "The organization's connection changed while disconnecting it. Try Disconnect again.",
  );
}

/**
 * Disconnect of a bot's fixed account (07.26 D-30), mirroring `disconnectOrg`: the bundle and the confidential client's
 * secret are read in one tenant transaction, the OAuth grant is revoked at the authorization server outside any
 * transaction (RFC 7009, best effort: the refresh token, else the access token; a key has nothing to revoke), then the
 * row and its sealed secret are deleted and `connector.bot_account_disconnected { agentId, serverId }` is audited in a
 * second one. The second transaction locks the row and deletes only the version that was revoked: a reconnect or a
 * refresh that committed while the revocation was in flight is read and revoked in turn; after `DISCONNECT_ATTEMPTS`
 * changes in a row it answers 409 `bot_connection_changed` and deletes nothing. A `pending` choice is removed the same
 * way (nothing to revoke). Null when the bot has no row for the server (nothing is sent then). The caller decides D-30.
 */
export async function disconnectBotConnection(
  core: Core,
  key: BotConnectionKey,
  /**
   * 07.41-25 security review: only this version of the account (`accountVersionOf`), checked before the grant is
   * revoked and again under the row lock before the delete; another version (replaced since) answers null, untouched.
   */
  opts: { expectedVersion?: string } = {},
): Promise<{ revoked: boolean } | null> {
  const other = (row: { id: string; connectedAt: string | Date | null }) =>
    opts.expectedVersion !== undefined && accountVersionOf(row) !== opts.expectedVersion;
  const store = storeOf(key);
  const sameVersion = (
    a: Pick<AccountRow, "id" | "secretId" | "updatedAt">,
    b: Pick<AccountRow, "id" | "secretId" | "updatedAt">,
  ) => a.id === b.id && a.secretId === b.secretId && a.updatedAt === b.updatedAt;
  for (let attempt = 0; attempt < DISCONNECT_ATTEMPTS; attempt++) {
    const found = await core.db.withTenant(store.tenant, async (tx) => {
      const row = await anyBotAccount(tx, key.agentId, key.serverId);
      if (!row || other(row)) return null;
      const version = { id: row.id, secretId: row.secretId, updatedAt: row.updatedAt };
      const bundle =
        row.status === "pending" ? null : await openBundle(tx, core, store, { ...row, status: row.status });
      if (bundle?.kind !== "oauth") return { version, revoke: null, clientSecret: undefined };
      return {
        version,
        revoke: tokenBundleOf(bundle),
        clientSecret: await clientSecretFor(tx, core, key.serverId, bundle.issuer, bundle.clientId),
      };
    });
    if (!found) return null;
    const revoked = found.revoke
      ? await revokeToken(egressFor(core.env), found.revoke, found.clientSecret)
      : false;
    const done = await core.db.withTenant(store.tenant, async (tx) => {
      const row = await anyBotAccount(tx, key.agentId, key.serverId, true);
      if (!row || other(row)) return null;
      if (!sameVersion(row, found.version)) return "changed" as const;
      await deleteAccount(tx, row);
      if (row.secretId) await core.secrets.remove(tx, row.secretId);
      await core.audit.record(tx, {
        action: "connector.bot_account_disconnected",
        resourceType: "connector_bot_connection",
        resourceId: row.id,
        metadata: { agentId: key.agentId, serverId: key.serverId },
      });
      return { revoked };
    });
    if (done !== "changed") return done;
    core.log.info(
      { serverId: key.serverId, agentId: key.agentId, attempt },
      "bot connection changed during Disconnect",
    );
  }
  throw new HttpError(
    409,
    "bot_connection_changed",
    "This bot's fixed account changed while disconnecting it. Try Disconnect again.",
  );
}
