import {
  accountMethodForMode,
  BOT_ACCOUNT_SENTENCES,
  type BotAccountBlockedReason,
  type BotAccountModeRequest,
  BotConnectorSetup,
  BotConnectorTestResponse,
  CONNECTOR_ACCOUNT_AAD_FORMS,
  type ConnectorAuthMode,
  type ConnectorErrorCode,
  isApiConnector,
  isOrgCredentialMode,
  isPerMemberMode,
  isRemoteMcp,
} from "@ocw/contracts";
import { connectorAccounts, mcpServers, mcpServerTools, orgMembers, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type AuthContext, authOf, type Core, tenant } from "../../core";
import { type Egress, egressFor } from "../../lib/egress";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { findBot, loadBotFacts } from "../bot-capabilities";
import { mcpServerUsable, setOAuthStatus } from "../mcp";
import { agentResource, orgResource, type PermissionService } from "../organization";
import { connectorApprovalSettings } from "../tool-approval";
import { clearAccounts } from "./account-store";
import { apiFlowCurrent } from "./api-oauth";
import { apiOAuthEgress } from "./api-oauth-egress";
import { pinAccountVersion } from "./api-versions";
import {
  accessTokenFor,
  accountVersionOf,
  asBotAccount,
  BotAccountChangedError,
  type BotAccountRow,
  ConnectorTokenUnavailableError,
  clientSecretFor,
  credentialKeyOf,
  disconnectBotConnection,
  oauthBundleOf,
  perMemberServer,
  storeBotConnection,
} from "./credentials";
import { botLandingUrl, type FlowRecord, flowAuth, HEADER_VALUE_RE, startOAuthFlow } from "./flow";
import { listTools, McpUpstreamError, stripControl } from "./mcp-client";
import { ConnectorOAuthError, exchangeCode, revokeToken, type TokenBundle } from "./oauth";
import { probeConnector } from "./probe";

/**
 * A bot's fixed connector account (07.26 D-29, D-30, D-31; AGS4-06): one account per (bot, per-member server), sealed
 * for that bot and that server (`botConnectionAad`), used by the connector proxy for every call of that bot whoever asks
 * it. Only the people D-30 names may set it: a personal agent's owner for their own agent; for a team bot, a person who
 * may configure it (`bot.configure`) AND manage MCP servers (`mcp.manage`), since the account is shared with everyone who
 * talks to the bot (like ADR-0036's organization account). Organization-credential servers already use the
 * organization's account and refuse one; other non-member modes are not proxied with an account at all.
 *
 * Every decision is taken now, in the caller's tenant transaction (RLS): another organization's bot or server is a 404,
 * someone else's personal agent is a 404 for everyone (`bot.read`), and a refused write changes nothing. No response,
 * audit row or log line ever carries the key or a token: audits carry `{ agentId, serverId }` only.
 */

type ServerRow = typeof mcpServers.$inferSelect;
/** A bot's fixed account (custody `bot` in `connector_accounts`), named as its callers name it. */
type BotConnectionRow = BotAccountRow;

/** What D-30 answers for a person and a bot (never throws: per-viewer views read it too). */
export type BotAccountPermission = "allowed" | "forbidden" | "not_found";

/**
 * The bot's fixed account in use for a server: its row while it is a credential (`connected` or `needs_reconnect`) on a
 * per-member server of the tx's organization (tenant RLS), else null (no row, a `pending` choice, or a server that is
 * not per-member: those calls use the asker's or the organization's account as before).
 */
export async function botConnectionFor(
  tx: Tx,
  agentId: string,
  serverId: string,
): Promise<BotConnectionRow | null> {
  const [hit] = await tx
    .select({ row: connectorAccounts, authMode: mcpServers.authMode })
    .from(connectorAccounts)
    .innerJoin(mcpServers, eq(mcpServers.id, connectorAccounts.serverId))
    .where(
      and(
        eq(connectorAccounts.custody, "bot"),
        eq(connectorAccounts.agentId, agentId),
        eq(connectorAccounts.serverId, serverId),
        inArray(connectorAccounts.status, ["connected", "needs_reconnect"]),
      ),
    )
    .limit(1);
  return hit && isPerMemberMode(hit.authMode) ? asBotAccount(hit.row) : null;
}

/**
 * D-30 for `userId` and the bot, decided now with the permission resolver: a missing or deleted bot, another
 * organization's, or one the person may not read (someone else's personal agent) is `not_found`; a personal agent is
 * its owner's alone (`bot.configure`); a team bot needs `bot.configure` on it AND `mcp.manage`. Never throws.
 */
export async function mayConfigureBotAccount(
  tx: Tx,
  perms: PermissionService,
  p: { userId: string; agentId: string },
): Promise<BotAccountPermission> {
  const rights = await botAccountRights(tx, perms, p);
  if (!rights) return "not_found";
  return rights.refused === null ? "allowed" : "forbidden";
}

type BotRow = NonNullable<Awaited<ReturnType<typeof findBot>>>;

/** What D-30 answers for a person and a bot, in detail (the sheet says why the fixed account is refused). */
interface BotAccountRights {
  bot: BotRow;
  /** `bot.configure` on the bot: the sheet's settings, and the Test. */
  canConfigure: boolean;
  /** Why this person may not set the bot's fixed account, before the server's mode; null = D-30 allows. */
  refused: Exclude<BotAccountBlockedReason, "org_credential_mode"> | null;
}

/**
 * D-30, decided now with the permission resolver (the one place it is written): null for a missing or deleted bot,
 * another organization's, or one the person may not read (someone else's personal agent); a personal agent's account is
 * its owner's alone (`bot.configure`); a team bot's needs `bot.configure` on it AND `mcp.manage`. Never throws.
 */
export async function botAccountRights(
  tx: Tx,
  perms: PermissionService,
  p: { userId: string; agentId: string },
): Promise<BotAccountRights | null> {
  const bot = await findBot(tx, p.agentId);
  if (!bot) return null;
  const resource = agentResource(await loadBotFacts(tx, bot), p.userId);
  const principal = { kind: "user" as const, userId: p.userId };
  if (!(await perms.decide(tx, principal, "bot.read", resource)).allowed) return null;
  const canConfigure = (await perms.decide(tx, principal, "bot.configure", resource)).allowed;
  if (bot.scope === "personal") {
    const own = canConfigure && bot.ownerUserId === p.userId;
    return { bot, canConfigure, refused: own ? null : "needs_bot_configure" };
  }
  if (!canConfigure) return { bot, canConfigure, refused: "needs_bot_configure" };
  const manages = (await perms.decide(tx, principal, "mcp.manage", orgResource())).allowed;
  return { bot, canConfigure, refused: manages ? null : "needs_mcp_manage" };
}

/** The bot for a person who may configure it (`bot.configure`): 404 when they may not read it, else 403. */
async function configurableBot(tx: Tx, perms: PermissionService, p: { userId: string; agentId: string }) {
  const rights = await botAccountRights(tx, perms, p);
  if (!rights) throw notFound("Bot not found", "agent_not_found");
  if (!rights.canConfigure) assertMayConfigure("forbidden");
  return rights.bot;
}

/** The route's answer to a D-30 refusal: 404 (the bot is not there for this person) or 403 with the contract sentence. */
export function assertMayConfigure(may: BotAccountPermission): void {
  if (may === "not_found") throw notFound("Bot not found", "agent_not_found");
  if (may === "forbidden") {
    throw new HttpError(403, "bot_account_not_allowed", BOT_ACCOUNT_SENTENCES.bot_account_not_allowed);
  }
}

/**
 * A server of the tx's organization that may hold a bot's fixed account, in `mode` when given (D-29): absent → 404
 * `connector_not_found`; an organization-credential mode → 409 `org_credential_mode`; any other non-member mode → 409
 * `not_per_member`; the other per-member mode → 409 `wrong_auth_mode`. `lock` holds the row (`for share`) until commit.
 */
export async function botAccountServer(
  tx: Tx,
  serverId: string,
  mode?: Extract<ConnectorAuthMode, "per_member_oauth" | "per_member_secret">,
  lock = false,
): Promise<ServerRow> {
  const row = await managedBotAccountServer(tx, serverId);
  if (isApiConnector(row.transport)) throw notFound("Connector not found", "connector_not_found");
  if (mode && row.authMode !== mode) {
    throw conflict(
      mode === "per_member_secret"
        ? "This connector signs in with an account, not a key"
        : "This connector takes a key, not a sign-in",
      "wrong_auth_mode",
    );
  }
  // Re-read under the lock (`for share`, as the member stores take it): a concurrent URL or mode change waits.
  const locked = lock ? await perMemberServer(tx, serverId, true) : row;
  if (!locked) throw conflict(BOT_ACCOUNT_SENTENCES.not_per_member, "not_per_member");
  return locked;
}

// Disconnect also applies to API accounts. Setup and probing stay MCP-only.
async function managedBotAccountServer(tx: Tx, serverId: string) {
  const [row] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  const userId = tenantOf(tx).userId;
  if (!row || !userId || !(await mcpServerUsable(tx, serverId, userId)))
    throw notFound("Connector not found", "connector_not_found");
  if (isOrgCredentialMode(row.authMode)) {
    throw conflict(BOT_ACCOUNT_SENTENCES.org_credential_mode, "org_credential_mode");
  }
  if (!isPerMemberMode(row.authMode)) throw conflict(BOT_ACCOUNT_SENTENCES.not_per_member, "not_per_member");
  return row;
}

/**
 * 07.41-25 (gap A): `botAccountServer`'s rule as a value for the connect path (it never throws): the server, usable by
 * the transaction's user, in a per-member mode (`mode` when given), or null.
 */
export async function botAccountServerOrNull(
  tx: Tx,
  serverId: string,
  mode?: Extract<ConnectorAuthMode, "per_member_oauth" | "per_member_secret">,
  lock = false,
): Promise<ServerRow | null> {
  try {
    return await botAccountServer(tx, serverId, mode, lock);
  } catch (err) {
    if (err instanceof HttpError) return null;
    throw err;
  }
}

/** Whether the server's catalog is still empty (the first connection probes it). */
async function hasNoTools(tx: Tx, serverId: string): Promise<boolean> {
  const [tool] = await tx
    .select({ name: mcpServerTools.name })
    .from(mcpServerTools)
    .where(eq(mcpServerTools.serverId, serverId))
    .limit(1);
  return tool === undefined;
}

/** What a write answers about the bot's connection (the sheet re-reads the rest): never a key, a token or a secret id. */
export interface BotConnectionSummary {
  status: "pending" | "connected" | "needs_reconnect";
  connectedAs: string | null;
  connectedAt: string | null;
}

export const botConnectionSummaryOf = (row: BotConnectionRow): BotConnectionSummary => ({
  status: row.status,
  connectedAs: row.connectedAs ? row.connectedAs.slice(0, 120) : null,
  connectedAt: row.connectedAt ? new Date(row.connectedAt).toISOString() : null,
});

/** The audit of a connect or replace (D-30): ids only. */
export async function auditBotAccountConnected(
  core: Core,
  tx: Tx,
  row: Pick<BotConnectionRow, "id" | "agentId" | "serverId">,
): Promise<void> {
  await core.audit.record(tx, {
    action: "connector.bot_account_connected",
    resourceType: "connector_bot_connection",
    resourceId: row.id,
    metadata: { agentId: row.agentId, serverId: row.serverId },
  });
}

/**
 * `PUT /agents/:id/connectors/:serverId/secret` (D-29, D-30): D-30 decided now, the server checked, the key validated
 * like a member's (one header line, with the server's prefix), sealed for the bot and bound to the server's URL, the
 * connect audited, then (outside the transaction) the catalog probed with the bot's header when it is still empty.
 */
export async function connectBotSecret(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  p: { agentId: string; serverId: string; value: string },
): Promise<BotConnectionSummary> {
  const auth = authOf(req);
  const value = p.value.trim();
  const stored = await core.db.withTenant(tenant(req), async (tx) => {
    assertMayConfigure(await mayConfigureBotAccount(tx, perms, { userId: auth.userId, agentId: p.agentId }));
    const server = await botAccountServer(tx, p.serverId, "per_member_secret", true);
    if (!value || !HEADER_VALUE_RE.test(`${server.memberHeaderPrefix ?? ""}${value}`)) {
      throw new HttpError(400, "invalid_key", "Enter the key without line breaks");
    }
    const row = await storeBotConnection(tx, core, {
      agentId: p.agentId,
      serverId: server.id,
      // The key goes only to the URL it was entered for (07.14 CR-01).
      bundle: { kind: "secret", value, ...(server.url ? { serverUrl: server.url } : {}) },
      connectedBy: auth.userId,
      connectedAs: null,
    });
    await auditBotAccountConnected(core, tx, row);
    return { server, row, needsProbe: await hasNoTools(tx, server.id) };
  });
  if (stored.needsProbe) {
    await probeConnector(
      core,
      { organizationId: auth.organizationId, userId: auth.userId, serverId: stored.server.id },
      {
        headerName: stored.server.memberHeaderName ?? "Authorization",
        headerValue: `${stored.server.memberHeaderPrefix ?? ""}${value}`,
        url: stored.server.url ?? "",
      },
    );
  }
  return botConnectionSummaryOf(stored.row);
}

/** The display name, in this organization, of the person who set a fixed account up; null when they are gone. */
export async function botConfigurerName(
  tx: Tx,
  row: Pick<BotConnectionRow, "connectedBy">,
): Promise<string | null> {
  if (!row.connectedBy) return null;
  const [who] = await tx
    .select({ name: orgMembers.displayName })
    .from(orgMembers)
    .where(eq(orgMembers.userId, row.connectedBy))
    .limit(1);
  return who?.name ?? null;
}

/**
 * The sentence a call through a fixed account that cannot be used answers (RESEARCH Pitfall 16): the asker cannot fix a
 * shared account, so it names the person who set it up instead of asking the asker to connect. `serverName` is already
 * cleaned for a sentence.
 */
export function botReconnectSentence(serverName: string, setBy: string | null): string {
  const ask = setBy ? `Ask ${setBy}, who set it up.` : "Ask the person who set it up.";
  return `The fixed ${serverName} account this bot uses needs to be reconnected. ${ask}`;
}

/**
 * `POST /agents/:id/connectors/:serverId/connect` (D-29, D-30): D-30 decided now and the server checked (a per-member
 * OAuth server), then the shared sign-in start with the bot as principal: the flow record names the bot (`agentId`), the
 * person who started it (`userId`) and the server, and lives 10 minutes in Redis only.
 */
export async function startBotOAuth(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  p: { agentId: string; serverId: string },
): Promise<{ authorizeUrl: string }> {
  const auth = authOf(req);
  const server = await core.db.withTenant(tenant(req), async (tx) => {
    assertMayConfigure(await mayConfigureBotAccount(tx, perms, { userId: auth.userId, agentId: p.agentId }));
    return botAccountServer(tx, p.serverId, "per_member_oauth");
  });
  return startOAuthFlow(core, req, { server, principal: "bot", agentId: p.agentId });
}

/** The `?error=` of a bot sign-in redirect to the bot's page: the member codes, and D-30's refusal at the callback. */
export type BotSignInError = ConnectorErrorCode | "bot_account_not_allowed";

/**
 * 07.41-25 (gap A): the chat `connect` card a bot sign-in started from (`flow.connect`), answered as the flow's own user
 * (the callback builds it through the chat bridge; this file never imports the card). Each answers the browser's next
 * stop (the card's chat), or null when the card could not be answered (then the bot's page, as before).
 */
export interface BotSignInCard {
  fail(code: BotSignInError): Promise<string | null>;
  /** `accountVersion`: the stored row's `accountVersionOf`, computed in the storing transaction (Undo names that one). */
  complete(accountId: string, providerLabel: string | null, accountVersion: string): Promise<string | null>;
}

/** How a bot sign-in's failure reads on its `connect` card (as `connectFailureOf`, plus D-30's refusal). */
export function connectBotFailureOf(code: BotSignInError): "vendor_cancel" | "service_down" | "not_allowed" {
  if (code === "access_denied") return "vendor_cancel";
  if (code === "flow_expired" || code === "bot_account_not_allowed" || code === "session_mismatch")
    return "not_allowed";
  return "service_down";
}

/**
 * A bot sign-in that failed at the callback: logged and audited by ids and a closed code (`principal: "bot"`), then the
 * browser lands on the bot's page with the code. Never a token, a code or provider text.
 */
export async function botSignInFailed(
  core: Core,
  req: FastifyRequest,
  reply: FastifyReply,
  flow: FlowRecord,
  code: BotSignInError,
  card?: BotSignInCard,
) {
  const agentId = flow.agentId ?? "";
  req.log.info({ serverId: flow.serverId, agentId, code, principal: "bot" }, "connector callback refused");
  await core.db
    .withTenant({ organizationId: flow.organizationId, userId: flow.userId }, (tx) =>
      core.audit.record(tx, {
        action: "connector.connect_failed",
        resourceType: "mcp_server",
        resourceId: flow.serverId,
        metadata: { serverId: flow.serverId, code, principal: "bot", agentId },
      }),
    )
    .catch(() => {});
  // 07.41-25: a sign-in started from a `connect` card fails its card too and lands in its chat; a session mismatch never
  // touches the card (as a member's).
  const location = card && code !== "session_mismatch" ? await card.fail(code) : null;
  return reply.redirect(
    location ?? botLandingUrl(core, agentId, { connector: flow.serverId, error: code }),
    302,
  );
}

/**
 * The bot branch of `GET /connectors/oauth/callback` (07.26 D-30, D-31), called after the shared checks (the flow
 * consumed first, the session's user and organization equal the flow's, RFC 9207 `iss`). The state is not authority:
 * D-30 is decided again for the person who started the flow, now (before the code is redeemed) and again in the store
 * transaction, so a person who lost `bot.configure` or `mcp.manage` (or the bot) within the 10 minutes stores nothing.
 * The server must still be per-member OAuth at the URL the flow discovered (CR-01). The code is redeemed exactly like a
 * member's, the bundle sealed for the bot (`storeBotConnection`, `connected_as` = the grant's account label) and the
 * connect audited; the catalog is probed with the bot's token when it is still empty. Every failure stores nothing,
 * revokes a grant it already holds and lands on the bot's page with a closed code.
 */
export async function completeBotSignIn(
  core: Core,
  perms: PermissionService,
  req: FastifyRequest,
  reply: FastifyReply,
  flow: FlowRecord,
  session: Pick<AuthContext, "sessionId" | "clientKind">,
  q: { code?: string | undefined; error?: string | undefined },
  card?: BotSignInCard,
) {
  const failed = (code: BotSignInError) => botSignInFailed(core, req, reply, flow, code, card);
  const agentId = flow.agentId;
  if (!agentId) return failed("flow_expired");
  const ctx = {
    organizationId: flow.organizationId,
    userId: flow.userId,
    sessionId: session.sessionId,
    clientKind: session.clientKind,
  };
  const mayNow = (tx: Tx) => mayConfigureBotAccount(tx, perms, { userId: flow.userId, agentId });
  // T-0726-16-E: only someone D-30 still allows completes the bot's sign-in.
  const may = await core.db.withTenant(ctx, mayNow).catch((): BotAccountPermission => "not_found");
  if (may !== "allowed") return failed("bot_account_not_allowed");
  if (q.error) return failed(q.error === "access_denied" ? "access_denied" : "token_exchange_failed");
  if (!q.code) return failed("token_exchange_failed");

  const prepared = await core.db.withTenant(ctx, async (tx) => {
    const server = await perMemberServer(tx, flow.serverId);
    // A server whose URL changed since the flow started is another target: the code is never redeemed (CR-01).
    if (
      server?.authMode !== "per_member_oauth" ||
      server.url !== flow.discovered.serverUrl ||
      !(await apiFlowCurrent(tx, core, flow, server)) ||
      !(await mcpServerUsable(tx, flow.serverId, flow.userId))
    )
      return null;
    return {
      clientSecret: await clientSecretFor(tx, core, flow.serverId, flow.client.issuer, flow.client.clientId),
    };
  });
  if (!prepared) return failed("flow_expired");
  const { d, client } = flowAuth(flow, prepared.clientSecret);
  const egress = flow.apiVersionId ? apiOAuthEgress(core) : egressFor(core.env);
  let bundle: TokenBundle;
  try {
    bundle = await exchangeCode(egress, d, client, {
      code: q.code,
      codeVerifier: flow.verifier,
      redirectUri: flow.redirectUri,
      ...(flow.scope ? { scope: flow.scope } : {}),
    });
  } catch (err) {
    return failed(err instanceof ConnectorOAuthError ? err.code : "token_exchange_failed");
  }

  let stored:
    | "forbidden"
    | "gone"
    | "changed"
    | "failed"
    | { needsProbe: boolean; accountId: string; accountVersion: string };
  try {
    stored = await core.db.withTenant(ctx, async (tx) => {
      if ((await mayNow(tx)) !== "allowed") return "forbidden" as const;
      // Held until commit: a concurrent URL or mode change waits, or has already happened and is read here.
      const server = await perMemberServer(tx, flow.serverId, true);
      if (
        server?.authMode !== "per_member_oauth" ||
        server.url !== flow.discovered.serverUrl ||
        !(await apiFlowCurrent(tx, core, flow, server)) ||
        !(await mcpServerUsable(tx, flow.serverId, flow.userId))
      ) {
        return "gone" as const;
      }
      const row = await storeBotConnection(tx, core, {
        agentId,
        serverId: flow.serverId,
        bundle: oauthBundleOf(bundle),
        connectedBy: flow.userId,
        connectedAs: bundle.accountLabel,
        // 07.41-25 security review: a sign-in started from a chat card never replaces an account set since.
        ...(card ? { onlyNew: true } : {}),
      });
      if (flow.apiVersionId)
        await pinAccountVersion(tx, { accountId: row.id, versionId: flow.apiVersionId }, core);
      if (server.oauthStatus === "needs_client" || server.oauthStatus === "error") {
        await setOAuthStatus(tx, server.id, null);
      }
      await auditBotAccountConnected(core, tx, row);
      return {
        needsProbe: !flow.apiVersionId && (await hasNoTools(tx, flow.serverId)),
        accountId: row.id,
        accountVersion: accountVersionOf(row),
      };
    });
  } catch (err) {
    stored = err instanceof BotAccountChangedError ? "changed" : "failed";
  }
  if (typeof stored === "string") {
    // Nothing was stored: do not leave a live grant behind at the provider.
    await revokeToken(egress, bundle, prepared.clientSecret);
    return failed(
      stored === "forbidden"
        ? "bot_account_not_allowed"
        : stored === "gone" || stored === "changed"
          ? "flow_expired"
          : "token_exchange_failed",
    );
  }
  if (stored.needsProbe) {
    await probeConnector(core, flow, {
      headerName: "Authorization",
      headerValue: `Bearer ${bundle.accessToken}`,
      url: flow.discovered.serverUrl,
    });
  }
  // 07.41-25: saved and probed, so a `connect` card becomes the receipt and the bot continues, in the chat.
  const location = card
    ? await card.complete(stored.accountId, bundle.accountLabel ?? null, stored.accountVersion)
    : null;
  return reply.redirect(location ?? botLandingUrl(core, agentId, { connector: flow.serverId }), 302);
}

// ---------------------------------------------------------------- the guided sheet (07.26-30: D-30, D-32, D-45)

/** The contract's caps (`BotConnectorSetup`, `BotConnectorTestResponse`). */
const SHEET_SCOPES_MAX = 32;
const SHEET_RULES_MAX = 200;
const TEST_TOOLS_MAX = 200;
const TEST_TOOL_NAME_MAX = 128;
const TEST_LABEL_MAX = 200;
const TEST_TIMEOUT_MS = 15_000;

/**
 * The server's host for the sheet: the URL's host name only (never a port or a path); a sandboxed stdio server has
 * none, so its sandbox server name stands in, cleaned to the host alphabet.
 */
function sheetHost(row: Pick<ServerRow, "url" | "sandboxServer">): string {
  if (row.url) {
    try {
      const host = new URL(row.url).hostname.toLowerCase();
      if (host) return host;
    } catch {
      // A stored URL always parses; fall through to the name below.
    }
  }
  const name = (row.sandboxServer ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/gu, "-")
    .replace(/^[-.]+|[-.]+$/gu, "")
    .slice(0, 63);
  return name || "sandbox";
}

const isoOrNull = (value: string | null) => (value ? new Date(value).toISOString() : null);

/** The bot's row for a server in any status (a `pending` choice included; tenant RLS). */
async function botRowOf(tx: Tx, agentId: string, serverId: string): Promise<BotConnectionRow | null> {
  const [row] = await tx
    .select()
    .from(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.custody, "bot"),
        eq(connectorAccounts.agentId, agentId),
        eq(connectorAccounts.serverId, serverId),
      ),
    )
    .limit(1);
  return asBotAccount(row);
}

/**
 * `GET /agents/:id/connectors/:serverId/setup` (D-32, UI-SPEC R18): everything the guided sheet shows, for the viewer,
 * decided now in the caller's tenant transaction. The bot must be readable (else 404 `agent_not_found`, someone else's
 * personal agent included) and the server in the organization (else 404 `connector_not_found`). The approval rules are
 * those that apply to this bot and this viewer (`connectorApprovalSettings` on the server's tool names); the approver is the
 * asker when the requester decides, an admin when named approvers do. The account choice says why a fixed account is
 * refused (D-30 for this person, or the server's mode). Parsed with the strict contract: never a URL, a secret id or a
 * value.
 */
export async function botAccountSetup(
  tx: Tx,
  perms: PermissionService,
  p: { viewerId: string; agentId: string; serverId: string },
): Promise<BotConnectorSetup> {
  const rights = await botAccountRights(tx, perms, { userId: p.viewerId, agentId: p.agentId });
  if (!rights) throw notFound("Bot not found", "agent_not_found");
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, p.serverId)).limit(1);
  if (!server || isApiConnector(server.transport) || !(await mcpServerUsable(tx, p.serverId, p.viewerId)))
    throw notFound("Connector not found", "connector_not_found");
  const tools = await tx
    .select({ openclawName: mcpServerTools.openclawName })
    .from(mcpServerTools)
    .where(eq(mcpServerTools.serverId, server.id))
    .orderBy(asc(mcpServerTools.openclawName));
  const subject = { agentId: p.agentId, userId: p.viewerId };
  const {
    always,
    afterOutside,
    approver,
    preferences: settings,
  } = await connectorApprovalSettings(
    tx,
    subject,
    tools.map((t) => t.openclawName),
  );
  const perMember = isPerMemberMode(server.authMode);
  const row = perMember ? await botRowOf(tx, p.agentId, server.id) : null;
  const preferences =
    rights.canConfigure && rights.bot.scope === "personal" && rights.bot.ownerUserId === p.viewerId
      ? settings.slice(0, SHEET_RULES_MAX)
      : undefined;
  return BotConnectorSetup.parse({
    ...(preferences ? { preferences } : {}),
    agentId: rights.bot.id,
    agentName: rights.bot.name,
    server: {
      id: server.id,
      name: server.name,
      host: sheetHost(server),
      transport: server.transport,
      authMode: server.authMode,
      scopes: (server.oauthScopes ?? []).slice(0, SHEET_SCOPES_MAX),
      status: server.status,
      lastProbeAt: isoOrNull(server.probedAt),
      toolCount: tools.length,
    },
    rules: {
      always: always.slice(0, SHEET_RULES_MAX),
      afterOutside: afterOutside.slice(0, SHEET_RULES_MAX),
      approver,
    },
    account: {
      mode: !perMember ? "organization" : row ? "fixed" : "member",
      fixedAllowed: perMember && rights.refused === null,
      blockedReason: perMember ? rights.refused : "org_credential_mode",
    },
    connection: row ? botConnectionSummaryOf(row) : null,
    canConfigure: rights.canConfigure,
  });
}

/**
 * `PUT /agents/:id/connectors/:serverId/account` (D-30): D-30 decided now and the server per-member (plan 16's 409s).
 * `fixed` records a `pending` choice when the bot has no row (a choice is no credential: the proxy keeps using each
 * asker's account until it is connected); `member` removes only a `pending` choice, never a connected account (the
 * sheet's Disconnect does that, revoking it).
 */
export async function setBotAccountMode(
  _core: Core,
  tx: Tx,
  perms: PermissionService,
  p: { userId: string; agentId: string; serverId: string; mode: BotAccountModeRequest["mode"] },
): Promise<void> {
  assertMayConfigure(await mayConfigureBotAccount(tx, perms, { userId: p.userId, agentId: p.agentId }));
  const server = await botAccountServer(tx, p.serverId, undefined, true);
  if (p.mode === "fixed") {
    // A choice holds no credential: the account's method is the one the server's mode takes, its name the default.
    const method = accountMethodForMode(server.authMode);
    if (method !== "oauth" && method !== "secret")
      throw conflict(BOT_ACCOUNT_SENTENCES.not_per_member, "not_per_member");
    await tx
      .insert(connectorAccounts)
      .values({
        organizationId: tenantOf(tx).organizationId,
        serverId: server.id,
        custody: "bot",
        method,
        audienceKind: "bot",
        agentId: p.agentId,
        label: "Bot account",
        labelKey: "bot account",
        aadForm: CONNECTOR_ACCOUNT_AAD_FORMS.bot,
        status: "pending",
        createdBy: p.userId,
      })
      .onConflictDoNothing({
        target: [connectorAccounts.organizationId, connectorAccounts.agentId, connectorAccounts.serverId],
        where: sql`custody = 'bot'`,
      });
    return;
  }
  await tx
    .delete(connectorAccounts)
    .where(
      and(
        eq(connectorAccounts.custody, "bot"),
        eq(connectorAccounts.agentId, p.agentId),
        eq(connectorAccounts.serverId, server.id),
        eq(connectorAccounts.status, "pending"),
      ),
    );
}

/**
 * `DELETE /agents/:id/connectors/:serverId/connection` (D-30): D-30 decided now and the server checked, then
 * `disconnectBotConnection` revokes an OAuth grant at the provider (best effort, outside any transaction), deletes the
 * row and its sealed secret and audits `connector.bot_account_disconnected { agentId, serverId }`. 404
 * `connection_not_found` when the bot has none.
 */
export async function disconnectBotAccount(
  core: Core,
  perms: PermissionService,
  p: {
    organizationId: string;
    userId: string;
    agentId: string;
    serverId: string;
    /** 07.41-25 security review: only this version of the account (a chat card's Undo); another answers 404. */
    expectedVersion?: string;
  },
): Promise<{ revoked: boolean }> {
  await core.db.withTenant({ organizationId: p.organizationId, userId: p.userId }, async (tx) => {
    assertMayConfigure(await mayConfigureBotAccount(tx, perms, { userId: p.userId, agentId: p.agentId }));
    await managedBotAccountServer(tx, p.serverId);
  });
  const done = await disconnectBotConnection(
    core,
    {
      organizationId: p.organizationId,
      agentId: p.agentId,
      serverId: p.serverId,
      principal: "bot",
      actingUserId: p.userId,
    },
    p.expectedVersion !== undefined ? { expectedVersion: p.expectedVersion } : {},
  );
  if (!done) throw notFound(BOT_ACCOUNT_SENTENCES.connection_not_found, "connection_not_found");
  return done;
}

/** Whether any answer arrived during a Test (status only): tells "unreachable" from "not an MCP server". */
function observing(egress: Egress, seen: { answered: boolean }): Egress {
  const watch = async (res: Promise<Response>): Promise<Response> => {
    const r = await res;
    seen.answered = true;
    return r;
  };
  return {
    fetch: (input, init, policy) => watch(egress.fetch(input, init, policy)),
    bound: (policy) => {
      const bound = egress.bound(policy);
      return ((input: string | URL | Request, init?: RequestInit) =>
        watch(bound(input, init))) as typeof fetch;
    },
  };
}

type TestFailure = Extract<BotConnectorTestResponse, { ok: false }>["code"];

/** A failed `tools/list` as a closed code (never server text): a refused credential is a reconnect. */
function testFailureOf(err: unknown, seen: { answered: boolean }): TestFailure {
  if (!(err instanceof McpUpstreamError)) return seen.answered ? "not_mcp" : "unreachable";
  switch (err.code) {
    case "timeout":
      return "timeout";
    case "unauthorized":
    case "insufficient_scope":
      return "needs_reconnect";
    case "egress_refused":
      return "unreachable";
    case "upstream_error":
      return seen.answered ? "not_mcp" : "unreachable";
  }
}

/**
 * `POST /agents/:id/connectors/:serverId/test` (D-32): `tools/list` with the account the bot will use, for a person who
 * may configure the bot (`bot.configure`, else 403 `bot_account_not_allowed`; 404 when they may not read it). The key is
 * the bot's fixed account when one is in use (`botConnectionFor`), else the tester's own member account; the credential
 * goes only to the URL it was granted for (07.14 CR-01) and only through the egress guard. The answer names the account
 * (`fixed` with its connected-as label, or `member`) and the tools (names cleaned and capped), or a closed code. Nothing
 * is stored, marked or audited: a refused credential is reported, never cleared.
 */
export async function testBotAccount(
  core: Core,
  perms: PermissionService,
  p: { organizationId: string; userId: string; agentId: string; serverId: string },
): Promise<BotConnectorTestResponse> {
  const ctx = { organizationId: p.organizationId, userId: p.userId };
  const { server, fixed } = await core.db.withTenant(ctx, async (tx) => {
    await configurableBot(tx, perms, { userId: p.userId, agentId: p.agentId });
    const row = await botAccountServer(tx, p.serverId);
    return { server: row, fixed: await botConnectionFor(tx, p.agentId, row.id) };
  });
  const key = credentialKeyOf(server, ctx, { botAccount: fixed ? { agentId: p.agentId } : null });
  const refused = (code: TestFailure): BotConnectorTestResponse => ({ ok: false, code });
  let token: Awaited<ReturnType<typeof accessTokenFor>>;
  try {
    token = await accessTokenFor(core, key);
  } catch (err) {
    if (err instanceof ConnectorTokenUnavailableError) return refused("unreachable");
    throw err;
  }
  if (!token.ok)
    return refused(token.reason === "needs_reconnect" ? "needs_reconnect" : "own_account_missing");
  if (!server.url || token.url !== server.url || !isRemoteMcp(server.transport)) {
    return refused("needs_reconnect");
  }
  const seen = { answered: false };
  try {
    const tools = await listTools(
      observing(egressFor(core.env), seen),
      { url: server.url, transport: server.transport },
      { headerName: token.headerName, headerValue: token.headerValue },
      { timeoutMs: TEST_TIMEOUT_MS },
    );
    return BotConnectorTestResponse.parse({
      ok: true,
      account: fixed ? "fixed" : "member",
      accountLabel: fixed?.connectedAs ? stripControl(fixed.connectedAs).slice(0, TEST_LABEL_MAX) : null,
      toolCount: tools.length,
      tools: tools.slice(0, TEST_TOOLS_MAX).map((t) => ({
        name: stripControl(t.name).slice(0, TEST_TOOL_NAME_MAX),
        readOnly: t.readOnly,
        destructive: t.destructive,
      })),
    });
  } catch (err) {
    return refused(testFailureOf(err, seen));
  }
}

/**
 * The agent delete route's hook (D-45; `createAgentModule`'s `connectors.onBotDeleted`), in its transaction: every fixed
 * account of the bot is deleted through `app.clear_connector_accounts(null, agentId, {bot})` (`clearAccounts`, the
 * caller's organization only) and each returned sealed secret removed with it, so the accounts and the secrets commit or
 * roll back together; one `connector.bot_account_disconnected { agentId, serverId }` per account. Tokens are destroyed
 * locally, never revoked (no egress inside a transaction, as the registry's clearing).
 */
export async function onBotDeleted(core: Core, tx: Tx, agentId: string): Promise<void> {
  const rows = await tx
    .select({ id: connectorAccounts.id, serverId: connectorAccounts.serverId })
    .from(connectorAccounts)
    .where(and(eq(connectorAccounts.custody, "bot"), eq(connectorAccounts.agentId, agentId)))
    .for("update");
  for (const secretId of await clearAccounts(tx, { serverId: null, agentId, custodies: ["bot"] })) {
    await core.secrets.remove(tx, secretId);
  }
  for (const row of rows) {
    await core.audit.record(tx, {
      action: "connector.bot_account_disconnected",
      resourceType: "connector_bot_connection",
      resourceId: row.id,
      metadata: { agentId, serverId: row.serverId },
    });
  }
}
