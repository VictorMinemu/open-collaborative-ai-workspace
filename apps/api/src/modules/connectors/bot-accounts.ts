import {
  BOT_ACCOUNT_SENTENCES,
  type ConnectorAuthMode,
  type ConnectorErrorCode,
  isOrgCredentialMode,
  isPerMemberMode,
} from "@ocw/contracts";
import { connectorBotConnections, mcpServers, mcpServerTools, orgMembers, type Tx } from "@ocw/db";
import { and, eq, inArray } from "drizzle-orm";
import type { FastifyReply, FastifyRequest } from "fastify";
import { type AuthContext, authOf, type Core, tenant } from "../../core";
import { egressFor } from "../../lib/egress";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { findBot, loadBotFacts } from "../bot-capabilities";
import { setOAuthStatus } from "../mcp";
import { agentResource, orgResource, type PermissionService } from "../organization";
import { clientSecretFor, oauthBundleOf, perMemberServer, storeBotConnection } from "./credentials";
import { botLandingUrl, type FlowRecord, flowAuth, HEADER_VALUE_RE, startOAuthFlow } from "./flow";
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
type BotConnectionRow = typeof connectorBotConnections.$inferSelect;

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
    .select({ row: connectorBotConnections, authMode: mcpServers.authMode })
    .from(connectorBotConnections)
    .innerJoin(mcpServers, eq(mcpServers.id, connectorBotConnections.serverId))
    .where(
      and(
        eq(connectorBotConnections.agentId, agentId),
        eq(connectorBotConnections.serverId, serverId),
        inArray(connectorBotConnections.status, ["connected", "needs_reconnect"]),
      ),
    )
    .limit(1);
  return hit && isPerMemberMode(hit.authMode) ? hit.row : null;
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
  const row = await findBot(tx, p.agentId);
  if (!row) return "not_found";
  const resource = agentResource(await loadBotFacts(tx, row), p.userId);
  const principal = { kind: "user" as const, userId: p.userId };
  if (!(await perms.decide(tx, principal, "bot.read", resource)).allowed) return "not_found";
  const configure = (await perms.decide(tx, principal, "bot.configure", resource)).allowed;
  if (row.scope === "personal") {
    return configure && row.ownerUserId === p.userId ? "allowed" : "forbidden";
  }
  if (!configure) return "forbidden";
  return (await perms.decide(tx, principal, "mcp.manage", orgResource())).allowed ? "allowed" : "forbidden";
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
  const [row] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  if (!row) throw notFound("Connector not found", "connector_not_found");
  if (isOrgCredentialMode(row.authMode)) {
    throw conflict(BOT_ACCOUNT_SENTENCES.org_credential_mode, "org_credential_mode");
  }
  if (!isPerMemberMode(row.authMode)) throw conflict(BOT_ACCOUNT_SENTENCES.not_per_member, "not_per_member");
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
 * A bot sign-in that failed at the callback: logged and audited by ids and a closed code (`principal: "bot"`), then the
 * browser lands on the bot's page with the code. Never a token, a code or provider text.
 */
export async function botSignInFailed(
  core: Core,
  req: FastifyRequest,
  reply: FastifyReply,
  flow: FlowRecord,
  code: BotSignInError,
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
  return reply.redirect(botLandingUrl(core, agentId, { connector: flow.serverId, error: code }), 302);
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
) {
  const failed = (code: BotSignInError) => botSignInFailed(core, req, reply, flow, code);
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
    if (server?.authMode !== "per_member_oauth" || server.url !== flow.discovered.serverUrl) return null;
    return {
      clientSecret: await clientSecretFor(tx, core, flow.serverId, flow.client.issuer, flow.client.clientId),
    };
  });
  if (!prepared) return failed("flow_expired");
  const { d, client } = flowAuth(flow, prepared.clientSecret);
  const egress = egressFor(core.env);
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

  let stored: "forbidden" | "gone" | "failed" | { needsProbe: boolean };
  try {
    stored = await core.db.withTenant(ctx, async (tx) => {
      if ((await mayNow(tx)) !== "allowed") return "forbidden" as const;
      // Held until commit: a concurrent URL or mode change waits, or has already happened and is read here.
      const server = await perMemberServer(tx, flow.serverId, true);
      if (server?.authMode !== "per_member_oauth" || server.url !== flow.discovered.serverUrl) {
        return "gone" as const;
      }
      const row = await storeBotConnection(tx, core, {
        agentId,
        serverId: flow.serverId,
        bundle: oauthBundleOf(bundle),
        connectedBy: flow.userId,
        connectedAs: bundle.accountLabel,
      });
      if (server.oauthStatus === "needs_client" || server.oauthStatus === "error") {
        await setOAuthStatus(tx, server.id, null);
      }
      await auditBotAccountConnected(core, tx, row);
      return { needsProbe: await hasNoTools(tx, flow.serverId) };
    });
  } catch {
    stored = "failed";
  }
  if (typeof stored === "string") {
    // Nothing was stored: do not leave a live grant behind at the provider.
    await revokeToken(egress, bundle, prepared.clientSecret);
    return failed(
      stored === "forbidden"
        ? "bot_account_not_allowed"
        : stored === "gone"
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
  return reply.redirect(botLandingUrl(core, agentId, { connector: flow.serverId }), 302);
}
