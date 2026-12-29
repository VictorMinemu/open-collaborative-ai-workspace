import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type ConnectorErrorCode,
  ConnectorOAuthCompleteRequest,
  ConnectorOAuthCompletion,
  ConnectSecretRequest,
  ConnectStartRequest,
  ConnectStartResponse,
  CreateMemberAccountShareRequest,
  connectorOAuthUrls,
  IdParams,
  isApiConnector,
  isOrgCredentialMode,
  isProviderHostedMode,
  McpServer,
  MemberAccountShare,
  MemberAccountShareList,
  type MemberConnector,
  MemberConnectorList,
  MemberConnector as MemberConnectorSchema,
  PER_MEMBER_MODES,
  ReadersPreview,
  usesConnectorProxy,
} from "@ocw/contracts";
import { connectorAccounts, mcpServers, mcpServerTools, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { FastifyBaseLogger, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, type AuthContext, authOf, type Core, tenant } from "../../core";
import type { ConnectCards } from "../../lib/chat-agent-bridge";
import { egressFor } from "../../lib/egress";
import { conflict, HttpError, notFound } from "../../lib/errors";
import { createConversationAccess } from "../chat";
import { getMcpServer, mcpReadOptions, mcpServerUsable, setOAuthStatus, usableMcpServerSql } from "../mcp";
import type { PermissionService } from "../organization";
import { orgResource } from "../organization";
import { pickAccount } from "./account-choice";
import { accountCandidates } from "./account-store";
import { registerAccountRoutes } from "./accounts";
import { advancedLimit } from "./advanced/key-routes";
import { apiFlowCurrent, apiMemberTargetCurrent } from "./api-oauth";
import { apiOAuthEgress } from "./api-oauth-egress";
import { pinAccountVersion } from "./api-versions";
import { type BotSignInCard, botSignInFailed, completeBotSignIn, connectBotFailureOf } from "./bot-accounts";
import { clientMetadataDocument } from "./client-metadata";
import { answerConnectCard as answerCard, connectFailureOf } from "./connect-api";
import {
  accessTokenFor,
  accountVersionOf,
  ConnectorTokenUnavailableError,
  type CredentialKey,
  clientSecretFor,
  credentialKeyOf,
  credentialReference,
  disconnect,
  oauthBundleOf,
  perMemberServer,
  primaryOrgAccountKey,
  reconnectReasonOf,
  storeConnection,
} from "./credentials";
import {
  CONNECTOR_CLIENT_NAME,
  connectFlowKey,
  credentialError,
  FlowRecord,
  flowAuth,
  HEADER_VALUE_RE,
  InstalledFlowState,
  installedFlowKey,
  STATE_RE,
  settingsUrl,
  startOAuthFlow,
} from "./flow";
import {
  ConnectorOAuthError,
  checkCallbackIssuer,
  type DiscoveredAuth,
  exchangeCode,
  revokeToken,
  type TokenBundle,
} from "./oauth";
import { completeOrgSignIn, orgSignInFailed } from "./org-routes";
import { probeConnector, probeHostedAccount } from "./probe";
import { providerState } from "./providers/registry";
import { createShare, listShares, previewReaders, revokeShare, type SharesDeps } from "./shares";
import { registerConnectorSheetRoutes } from "./sheet";

const tags = ["connectors"];

// Moved to `flow.ts` (07.14 PD-06); re-exported so existing imports keep working.
export { CONNECT_FLOW_TTL_S, CONNECTOR_CLIENT_NAME, connectFlowKey } from "./flow";

/** Query of the authorization response. Only these fields are read; `error_description` is never used or shown. */
const CallbackQuery = z.object({
  state: z.string().max(512).optional(),
  code: z.string().max(4096).optional(),
  iss: z.string().max(2048).optional(),
  error: z.string().max(256).optional(),
});

type ServerRow = typeof mcpServers.$inferSelect;
/** What a member's own account shows on the listing (a stored member row or its `connector_accounts` twin). */
type MemberAccountView = Pick<
  typeof connectorAccounts.$inferSelect,
  "connectedAt" | "lastUsedAt" | "scopes" | "accountLabel" | "lastError"
> & { status: "connected" | "needs_reconnect" };

function oauthStatusOf(core: Core, server: ServerRow): MemberConnector["oauthStatus"] {
  if (server.authMode !== "per_member_oauth") return null;
  if (!connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL).oauthAvailable) return "https_required";
  return server.oauthStatus ?? "ready";
}

function memberConnectorOf(core: Core, server: ServerRow, row: MemberAccountView | null): MemberConnector {
  const key = server.authMode === "per_member_secret";
  const api = isApiConnector(server.transport);
  return {
    ...(api ? { api: true as const } : {}),
    serverId: server.id,
    name: server.name,
    safeName: server.safeName,
    authMode: key ? "per_member_secret" : "per_member_oauth",
    status: row?.status ?? "not_connected",
    connectedAt: row ? new Date(row.connectedAt).toISOString() : null,
    lastUsedAt: row?.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
    scopes: row?.status === "connected" ? row.scopes : [],
    oauthStatus: oauthStatusOf(core, server),
    secretHeaderName: key && !api ? (server.memberHeaderName ?? "Authorization") : null,
    secretHeaderPrefix: key && !api ? (server.memberHeaderPrefix ?? null) : null,
    accountLabel: !key && row?.status === "connected" ? (row.accountLabel ?? null) : null,
    reconnectReason: row?.status === "needs_reconnect" ? reconnectReasonOf(row.lastError) : null,
  };
}

const missing = () => notFound("Connector not found", "connector_not_found");

/** Settings retries always resolve the current audience and pin the selected ID before opening a session. */
async function retryHostedProbe(
  core: Core,
  actor: { organizationId: string; userId: string },
  serverId: string,
  ownerAccountId?: string,
) {
  const { organizationId, userId } = actor;
  const ctx = { organizationId, userId };
  const account = await core.db.withTenant(ctx, async (tx) => {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId));
    if (
      !server?.orgEnabled ||
      !isProviderHostedMode(server.authMode) ||
      server.url !== core.env.composioBaseUrl ||
      (ownerAccountId && (server.status !== "error" || (await providerState(tx, core)) !== "on"))
    )
      throw missing();
    const candidates = await accountCandidates(tx, { serverId, userId, agentId: null });
    const chosen = pickAccount({
      candidates,
      boundAccountId: ownerAccountId,
      accountChoice: server.accountChoice,
    });
    if (ownerAccountId && (!("account" in chosen) || chosen.account.custody !== "member")) throw missing();
    if (!("account" in chosen)) throw credentialError("not_connected", server);
    if (chosen.account.status !== "connected") throw credentialError("needs_reconnect", server);
    return chosen.account;
  });
  const { accountId, audienceKind } = account;
  const result = await probeHostedAccount(core, {
    ...ctx,
    serverId,
    accountId,
    audience: { kind: audienceKind },
  });
  await core.db.withTenant(ctx, (tx) =>
    core.audit.record(tx, {
      action: "connector.probed",
      resourceType: "mcp_server",
      resourceId: serverId,
      result: result.ok ? "success" : "error",
      metadata: {
        serverId,
        accountId,
        audience: audienceKind,
        surface: "settings_probe",
        ...(result.code ? { code: result.code } : {}),
      },
    }),
  );
  return result;
}

/** A per-member connector of the caller's organization in the expected mode: 404 when absent, 409 in another mode. */
async function serverIn(tx: Tx, id: string, mode?: ServerRow["authMode"], lock = false): Promise<ServerRow> {
  const server = await perMemberServer(tx, id, lock);
  if (!server || (mode && !(await mcpServerUsable(tx, id, tenantOf(tx).userId ?? "")))) throw missing();
  if (mode && isApiConnector(server.transport))
    throw conflict("Use the API connection card", "api_connector_managed");
  if (mode && server.authMode !== mode) {
    throw conflict(
      mode === "per_member_secret"
        ? "This connector signs in with an account, not a key"
        : "This connector takes a key, not a sign-in",
      "wrong_auth_mode",
    );
  }
  return server;
}

/** `connector.connect_failed` for a member sign-in, ids and the closed code only (the cookie and installed paths). */
async function recordConnectFailed(
  core: Core,
  log: FastifyBaseLogger,
  f: FlowRecord,
  code: ConnectorErrorCode,
): Promise<void> {
  log.info({ serverId: f.serverId, code }, "connector callback refused");
  await core.db
    .withTenant({ organizationId: f.organizationId, userId: f.userId }, (tx) =>
      core.audit.record(tx, {
        action: "connector.connect_failed",
        resourceType: "mcp_server",
        resourceId: f.serverId,
        metadata: { serverId: f.serverId, code },
      }),
    )
    .catch(() => {});
}

type Redeemed =
  | { ok: true; serverId: string; accountId: string; accountVersion: string; providerLabel: string | null }
  | { ok: false; code: ConnectorErrorCode };

/**
 * Redeems a member's authorization code (07.4-10): the permission and server re-decision, the code exchange with the
 * server-side verifier, the sealed connection, `connector.connected`, the probe, and a token revocation when nothing
 * could be stored. Shared by the cookie callback and the installed completion (ADR-0116); the caller records a
 * failure.
 */
async function redeemMemberCode(
  core: Core,
  perms: PermissionService,
  f: FlowRecord,
  ctx: Pick<AuthContext, "organizationId" | "userId" | "sessionId" | "clientKind">,
  code: string,
): Promise<Redeemed> {
  const prepared = await core.db.withTenant(ctx, async (tx) => {
    const server = await perMemberServer(tx, f.serverId);
    // A server whose URL changed since the flow started is another target: the code is never redeemed (CR-01).
    if (
      server?.authMode !== "per_member_oauth" ||
      server.url !== f.discovered.serverUrl ||
      !(await apiFlowCurrent(tx, core, f, server)) ||
      !(await apiMemberTargetCurrent(tx, f)) ||
      !(await mcpServerUsable(tx, f.serverId, f.userId)) ||
      !(await perms.decide(tx, { kind: "user", userId: f.userId }, "connector.connect", orgResource()))
        .allowed
    )
      return null;
    const clientSecret = await clientSecretFor(tx, core, f.serverId, f.client.issuer, f.client.clientId);
    return { server, clientSecret };
  });
  if (!prepared) return { ok: false, code: "flow_expired" };
  const { d, client } = flowAuth(f, prepared.clientSecret);
  const egress = f.apiVersionId ? apiOAuthEgress(core) : egressFor(core.env);
  let bundle: TokenBundle;
  try {
    bundle = await exchangeCode(egress, d, client, {
      code,
      codeVerifier: f.verifier,
      redirectUri: f.redirectUri,
      ...(f.scope ? { scope: f.scope } : {}),
    });
  } catch (err) {
    return { ok: false, code: err instanceof ConnectorOAuthError ? err.code : "token_exchange_failed" };
  }

  type Stored = {
    needsProbe: boolean;
    accountId: string;
    accountVersion: string;
    providerLabel: string | null;
  };
  let stored: "gone" | Stored;
  try {
    stored = await core.db.withTenant(ctx, async (tx): Promise<"gone" | Stored> => {
      // Held until commit: a concurrent URL or mode change waits, or has already happened and is read here.
      const server = await perMemberServer(tx, f.serverId, true);
      if (
        server?.authMode !== "per_member_oauth" ||
        server.url !== f.discovered.serverUrl ||
        !(await apiFlowCurrent(tx, core, f, server)) ||
        !(await mcpServerUsable(tx, f.serverId, f.userId)) ||
        !(await perms.decide(tx, { kind: "user", userId: f.userId }, "connector.connect", orgResource()))
          .allowed ||
        !(await apiMemberTargetCurrent(tx, f, true))
      )
        return "gone";
      const row = await storeConnection(tx, core, {
        userId: f.userId,
        serverId: f.serverId,
        bundle: oauthBundleOf(bundle),
        ...(f.account ? { account: f.account } : {}),
      });
      if (f.apiVersionId) await pinAccountVersion(tx, { accountId: row.id, versionId: f.apiVersionId }, core);
      if (server.oauthStatus === "needs_client" || server.oauthStatus === "error") {
        await setOAuthStatus(tx, server.id, null);
      }
      await core.audit.record(tx, {
        action: "connector.connected",
        resourceType: "connector_connection",
        resourceId: row.id,
        metadata: {
          serverId: f.serverId,
          connectionId: row.id,
          method: "oauth",
          issuer: bundle.issuer,
        },
      });
      const [tool] = await tx
        .select({ name: mcpServerTools.name })
        .from(mcpServerTools)
        .where(eq(mcpServerTools.serverId, f.serverId))
        .limit(1);
      return {
        needsProbe: !f.apiVersionId && (server.status === "error" || tool === undefined),
        accountId: row.id,
        accountVersion: accountVersionOf(row),
        providerLabel: row.accountLabel ?? null,
      };
    });
  } catch {
    // Nothing was stored: do not leave a live grant behind at the provider.
    await revokeToken(egress, bundle, prepared.clientSecret);
    return { ok: false, code: "token_exchange_failed" };
  }
  if (stored === "gone") {
    await revokeToken(egress, bundle, prepared.clientSecret);
    return { ok: false, code: "flow_expired" };
  }
  if (stored.needsProbe) {
    await probeConnector(core, f, {
      headerName: "Authorization",
      headerValue: `Bearer ${bundle.accessToken}`,
      url: f.discovered.serverUrl,
    });
  }
  return {
    ok: true,
    serverId: f.serverId,
    accountId: stored.accountId,
    accountVersion: stored.accountVersion,
    providerLabel: stored.providerLabel,
  };
}

/** ADR-0116: an installed sign-in whose record is gone. Fixed text, no redirect, nothing from the query. */
function installedExpiredPage(reply: FastifyReply) {
  return reply
    .code(200)
    .header("cache-control", "no-store")
    .header("referrer-policy", "no-referrer")
    .header("content-security-policy", "default-src 'none'; frame-ancestors 'none'")
    .header("x-content-type-options", "nosniff")
    .type("text/html; charset=utf-8")
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tandem</title></head><body><p>This sign-in expired. Return to Tandem and try again.</p></body></html>`,
    );
}

/**
 * ADR-0116: the one-time release of an installed sign-in. Minted at the callback, stored only as its sha256, and sent
 * once to the starting machine's loopback; the completion must present it.
 */
const mintRelease = () => randomBytes(32).toString("base64url");
const releaseDigest = (release: string) => createHash("sha256").update(release).digest();
/** Constant-time comparison of a presented release against the stored hash. */
function releaseMatches(release: string, storedHex: string): boolean {
  const stored = Buffer.from(storedHex, "hex");
  const presented = releaseDigest(release);
  return stored.length === presented.length && timingSafeEqual(stored, presented);
}

/** Deletes the completion record only if it is still the value read (one use, no race between two completions). */
const CONSUME = "if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) end return 0";
/** Replaces a still-pending installed record with its outcome, keeping its TTL (never revives an ended one). */
const PARK =
  "local v = redis.call('get',KEYS[1]) if v and cjson.decode(v).status == 'pending' then redis.call('set',KEYS[1],ARGV[1],'KEEPTTL') return 1 end return 0";

/**
 * Member connector routes (Phase 07.4, D-01 … D-03, D-07 item 4; CONN-01, CONN-02). Each member reads and changes only
 * their own connection: every route keys on the session user, the connector is resolved inside the caller's tenant
 * transaction (another organization's id is a 404) and RLS hides every other member's row. No response or redirect
 * carries a token, refresh token, code, verifier, client secret or member key: redirects carry a connector id or a
 * `ConnectorErrorCode`, and request logs never carry a query string (app.ts).
 */
export function registerConnectorRoutes(app: App, core: Core, perms: PermissionService): void {
  registerAccountRoutes(app, core, perms);
  registerConnectorSheetRoutes(app, core, perms);
  const redis = core.bus.pub;
  const member = {
    config: { authz: "user" as const },
    preHandler: [core.identity.requireUser, perms.requirePermission("connector.connect")],
  };
  const urls = () => connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL);
  const webUrl = (query: Record<string, string>) => settingsUrl(core, "member", query);

  // Listing is decided here, not by a preHandler: without `connector.connect` (Bots off, a deny rule) the member still
  // sees their OWN connections so they can withdraw them (WINDOWS #196; DELETE below), and nothing else.
  app.get(
    "/connectors",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      schema: { tags, response: { 200: MemberConnectorList } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      markDecided(req);
      const userId = authOf(req).userId;
      return core.db.withTenant(tenant(req), async (tx) => {
        const canConnect = await perms.can(req, tx, "connector.connect");
        const servers = await tx
          .select({ server: mcpServers, usable: usableMcpServerSql(userId) })
          .from(mcpServers)
          // Member modes only: an organization-account server is the organization's, never a member's (07.14).
          .where(inArray(mcpServers.authMode, [...PER_MEMBER_MODES]))
          .orderBy(asc(mcpServers.name), asc(mcpServers.createdAt));
        // The caller's own member-custody accounts (07.40 D-04): RLS and the restrictive owner policy hide every other
        // member's, and the owner filter keeps this listing to the caller even for a lens that could read more.
        const rows = (
          await tx
            .select({
              account: connectorAccounts,
              name: mcpServers.name,
              mode: mcpServers.authMode,
              inventory: mcpServers.status,
              enabled: mcpServers.orgEnabled,
              base: mcpServers.url,
              usable: usableMcpServerSql(userId),
            })
            .from(connectorAccounts)
            .innerJoin(mcpServers, eq(mcpServers.id, connectorAccounts.serverId))
            .where(and(eq(connectorAccounts.custody, "member"), eq(connectorAccounts.ownerUserId, userId)))
            .orderBy(asc(mcpServers.name), asc(connectorAccounts.label))
        ).flatMap(({ account: r, name, mode, inventory, enabled, base, usable }) =>
          r.status === "pending"
            ? []
            : [
                {
                  ...r,
                  status: r.status,
                  name,
                  mode,
                  retry:
                    r.method === "provider" &&
                    r.status === "connected" &&
                    inventory === "error" &&
                    enabled &&
                    usable &&
                    base === core.env.composioBaseUrl,
                },
              ],
        );
        const retryEnabled =
          canConnect && rows.some((r) => r.retry) && (await providerState(tx, core)) === "on";
        const byServer = new Map(rows.filter((r) => r.isDefault).map((r) => [r.serverId, r]));
        const listed = servers.filter(
          ({ server, usable }) => (canConnect && usable) || byServer.has(server.id),
        );
        return {
          // Hosted sign-ins are individual withdrawal targets, even after access narrows.
          hostedAccounts: rows
            .filter((r) => r.method === "provider" && isProviderHostedMode(r.mode))
            .map(({ id, serverId, name, label, status, retry }) => ({
              id,
              serverId,
              name,
              label,
              status,
              ...(retry && retryEnabled ? { retryProbe: true as const } : {}),
            })),
          connectors: listed.map(({ server: s, usable }) => ({
            ...memberConnectorOf(core, s, byServer.get(s.id) ?? null),
            usable: usable && canConnect,
            accountCount: rows.filter((r) => r.serverId === s.id).length,
            defaultAccountId: byServer.get(s.id)?.id ?? null,
          })),
          oauth: urls(),
          canConnect,
        };
      });
    },
  );

  app.post(
    "/connectors/:id/connect",
    {
      ...member,
      logLevel: "info",
      bodyLimit: 1024,
      // The body is optional: only the installed client sends one, with its loopback (ADR-0116).
      schema: {
        tags,
        params: IdParams,
        body: ConnectStartRequest.nullish(),
        response: { 200: ConnectStartResponse },
      },
    },
    async (req) => {
      const server = await core.db.withTenant(tenant(req), (tx) =>
        serverIn(tx, req.params.id, "per_member_oauth"),
      );
      return startOAuthFlow(core, req, { server, principal: "member", loopback: req.body?.loopback });
    },
  );

  // The authorization server sends the browser here (D-02): a member's own sign-in, an admin's sign-in for the
  // organization (07.14, `FlowRecord.principal`), or a bot's fixed account (07.26). Public: the session is checked by
  // hand against the flow, which is consumed FIRST so a mismatch or a replay can never be retried (T-07.4-10-01/02,
  // T-07.14-07-01). An unknown or used state names no flow, so it goes back to the member page.
  app.get(
    "/connectors/oauth/callback",
    { config: { authz: "public" }, logLevel: "info", schema: { tags, hide: true } },
    async (req, reply) => {
      reply.header("cache-control", "no-store").header("referrer-policy", "no-referrer");
      const fail = (code: ConnectorErrorCode, serverId?: string) =>
        reply.redirect(webUrl(serverId ? { error: code, connector: serverId } : { error: code }), 302);
      const parsed = CallbackQuery.safeParse(req.query);
      const q = parsed.success ? parsed.data : {};
      const raw = q.state && STATE_RE.test(q.state) ? await redis.getDel(connectFlowKey(q.state)) : null;
      let flow: FlowRecord | null = null;
      try {
        const candidate = raw ? FlowRecord.safeParse(JSON.parse(raw)) : null;
        flow = candidate?.success ? candidate.data : null;
      } catch {
        flow = null;
      }
      if (!flow) {
        req.log.info({ code: "flow_expired" }, "connector callback refused");
        return fail("flow_expired");
      }
      const f = flow;
      const failed = async (code: ConnectorErrorCode) => {
        await recordConnectFailed(core, req.log, f, code);
        return fail(code, f.serverId);
      };
      // ADR-0116: an installed member sign-in. The system browser has no desktop session, so the outcome is parked
      // under the flow id, bound to a one-time release that is sent only to the starting machine's loopback listener.
      // A browser elsewhere (a victim consenting to someone else's flow) reaches its own 127.0.0.1, where nothing
      // holds this flow's token, so the code is never redeemed. The code and the release never appear together in a
      // URL the provider saw.
      if (f.completion === "installed" && f.flowId && f.sessionId && f.loopback) {
        const binding = {
          userId: f.userId,
          organizationId: f.organizationId,
          sessionId: f.sessionId,
          serverId: f.serverId,
        };
        const release = mintRelease();
        const releaseHash = releaseDigest(release).toString("hex");
        let outcome: InstalledFlowState;
        try {
          checkCallbackIssuer(
            f.discovered.metadata as unknown as DiscoveredAuth["metadata"],
            f.discovered.issuer,
            q.iss ?? null,
          );
          outcome = q.error
            ? {
                status: "failed",
                ...binding,
                releaseHash,
                code: q.error === "access_denied" ? "access_denied" : "token_exchange_failed",
              }
            : q.code
              ? { status: "ready", ...binding, releaseHash, flow: f, code: q.code }
              : { status: "failed", ...binding, releaseHash, code: "token_exchange_failed" };
        } catch {
          outcome = { status: "failed", ...binding, releaseHash, code: "issuer_mismatch" };
        }
        // Only a record still pending takes the outcome: a release presented before the callback already ended it.
        const parked = await redis.eval(PARK, {
          keys: [installedFlowKey(f.flowId)],
          arguments: [JSON.stringify(outcome)],
        });
        if (parked !== 1) {
          req.log.info({ serverId: f.serverId, code: "flow_expired" }, "connector callback refused");
          return installedExpiredPage(reply);
        }
        if (outcome.status === "failed") await recordConnectFailed(core, req.log, f, outcome.code);
        return reply
          .code(303)
          .header("cache-control", "no-store")
          .header("referrer-policy", "no-referrer")
          .header(
            "location",
            `http://127.0.0.1:${f.loopback.port}/ocw/connector/${f.loopback.flowToken}?release=${release}`,
          )
          .send();
      }
      // The checks every principal shares fail on the flow's own page (a bot's on the bot's, 07.26).
      const sharedFailed = (code: "session_mismatch" | "issuer_mismatch") =>
        f.principal === "organization"
          ? orgSignInFailed(core, req, reply, f, code)
          : f.principal === "bot"
            ? botSignInFailed(core, req, reply, f, code, botCard())
            : f.connect && code === "issuer_mismatch"
              ? connectFailed(code)
              : failed(code);
      /**
       * 07.41-05 (D-02 station 8): a member sign-in started from a `connect` card answers that card and lands in its chat
       * (`f.connect` only; every other flow keeps the redirects above and below). Run as the flow's own user, whose
       * session the callback has checked first: a session mismatch never touches the card. The route comes back
       * validated as an internal app route; anything else falls back to the flow's usual redirect. The one
       * implementation the organization callbacks use too (`connect-api.ts`, 07.41 review IN-06).
       */
      const answerConnectCard = (act: (cards: ConnectCards, tx: Tx) => Promise<{ route: string | null }>) =>
        answerCard(core, req, f, act);
      /**
       * 07.41-25 (gap A): a bot's fixed account sign-in started from a `connect` card answers that card the same way (the
       * one `answerConnectCard`), as the flow's own user; undefined for every other bot sign-in (the bot's page).
       */
      const botCard = (): BotSignInCard | undefined => {
        const connect = f.connect;
        if (!connect) return undefined;
        return {
          fail: (code) =>
            answerConnectCard((cards, tx) =>
              cards.fail(tx, {
                requestId: connect.requestId,
                actionHash: connect.actionHash,
                userId: f.userId,
                code: connectBotFailureOf(code),
              }),
            ),
          complete: (accountId, providerLabel, accountVersion) =>
            answerConnectCard((cards, tx) =>
              cards.complete(tx, {
                requestId: connect.requestId,
                actionHash: connect.actionHash,
                userId: f.userId,
                serverId: f.serverId,
                accountId,
                accountVersion,
                providerLabel,
              }),
            ),
        };
      };
      /** `failed`, then the card fails too (vendor cancel, service down, or no longer allowed) and the chat opens. */
      const connectFailed = async (code: ConnectorErrorCode) => {
        const connect = f.connect;
        if (!connect) return failed(code);
        req.log.info({ serverId: f.serverId, code }, "connector callback refused");
        await core.db
          .withTenant({ organizationId: f.organizationId, userId: f.userId }, (tx) =>
            core.audit.record(tx, {
              action: "connector.connect_failed",
              resourceType: "mcp_server",
              resourceId: f.serverId,
              metadata: { serverId: f.serverId, code },
            }),
          )
          .catch(() => {});
        const location = await answerConnectCard((cards, tx) =>
          cards.fail(tx, {
            requestId: connect.requestId,
            actionHash: connect.actionHash,
            userId: f.userId,
            code: connectFailureOf(code),
          }),
        );
        return location ? reply.redirect(location, 302) : fail(code, f.serverId);
      };

      // Account binding (T-07.4-10-01): only the user who started the flow, in the same organization, completes it.
      const session = await core.identity.authenticate(req.headers).catch(() => null);
      if (!session || session.userId !== f.userId || session.organizationId !== f.organizationId) {
        return sharedFailed("session_mismatch");
      }
      // RFC 9207 before anything else in the response: on a mix-up its error fields are not trusted either.
      const metadata = f.discovered.metadata as unknown as DiscoveredAuth["metadata"];
      try {
        checkCallbackIssuer(metadata, f.discovered.issuer, q.iss ?? null);
      } catch {
        return sharedFailed("issuer_mismatch");
      }
      if (f.principal === "organization") return completeOrgSignIn(core, perms, req, reply, f, session, q);
      if (f.principal === "bot") return completeBotSignIn(core, perms, req, reply, f, session, q, botCard());
      // 07.41-05: a sign-in started from a `connect` card fails its card too (`connectFailed` = `failed` without it).
      const memberFailed = f.connect ? connectFailed : failed;
      if (q.error)
        return memberFailed(q.error === "access_denied" ? "access_denied" : "token_exchange_failed");
      if (!q.code) return memberFailed("token_exchange_failed");

      const redeemed = await redeemMemberCode(
        core,
        perms,
        f,
        {
          organizationId: f.organizationId,
          userId: f.userId,
          sessionId: session.sessionId,
          clientKind: session.clientKind,
        },
        q.code,
      );
      if (!redeemed.ok) return memberFailed(redeemed.code);
      // 07.41-05 (D-02 station 8): saved and probed, so the card becomes the receipt and the bot continues, in the chat.
      const connect = f.connect;
      if (connect) {
        const saved = redeemed;
        const location = await answerConnectCard((cards, tx) =>
          cards.complete(tx, {
            requestId: connect.requestId,
            actionHash: connect.actionHash,
            userId: f.userId,
            serverId: f.serverId,
            accountId: saved.accountId,
            accountVersion: saved.accountVersion,
            providerLabel: saved.providerLabel,
          }),
        );
        if (location) return reply.redirect(location, 302);
      }
      if (f.account)
        return reply.redirect(
          core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "") +
            "/connectors/" +
            f.serverId +
            "?connected=" +
            redeemed.accountId +
            "#accounts",
          302,
        );
      return reply.redirect(webUrl({ connected: f.serverId }), 302);
    },
  );

  // ADR-0116: the installed client redeems its member sign-in with the release its loopback received. Only the session
  // that started the flow sees it: any other session, user or organization gets a 404 and the record stays for its
  // owner. A wrong release, or one presented before the callback, ends the sign-in (record deleted, audited); the
  // right one uses the stored outcome once (compare-and-delete), and a ready code is redeemed exactly as the cookie
  // callback redeems it.
  app.post(
    "/connectors/oauth/complete",
    {
      config: {
        authz: "user" as const,
        rateLimit: {
          max: 60,
          timeWindow: "1 minute",
          hook: "preHandler" as const,
          keyGenerator: (r: FastifyRequest) => `connector-oauth-complete:${r.auth?.userId ?? r.ip}`,
        },
      },
      preHandler: [core.identity.requireUser],
      bodyLimit: 256,
      logLevel: "info",
      schema: {
        tags,
        body: ConnectorOAuthCompleteRequest,
        response: { 200: ConnectorOAuthCompletion },
      },
    },
    async (req, reply): Promise<ConnectorOAuthCompletion> => {
      reply.header("cache-control", "no-store");
      // Decided here: the record's owner is the only reader, and redemption re-decides `connector.connect`.
      markDecided(req);
      const auth = authOf(req);
      const key = installedFlowKey(req.body.flowId);
      const raw = await redis.get(key);
      let state: InstalledFlowState | null = null;
      try {
        const parsed = raw ? InstalledFlowState.safeParse(JSON.parse(raw)) : null;
        state = parsed?.success ? parsed.data : null;
      } catch {
        state = null;
      }
      if (!raw || !state) return { status: "failed", code: "flow_expired" };
      if (
        state.userId !== auth.userId ||
        state.organizationId !== auth.organizationId ||
        state.sessionId !== auth.sessionId
      ) {
        req.log.info("connector sign-in completion refused: another session");
        throw notFound("Not found", "not_found");
      }
      if (state.status === "pending" || !releaseMatches(req.body.release, state.releaseHash)) {
        const ended = await redis.eval(CONSUME, { keys: [key], arguments: [raw] });
        if (ended !== 1) return { status: "failed", code: "flow_expired" };
        req.log.info(
          { serverId: state.serverId, code: "session_mismatch" },
          "connector sign-in release refused",
        );
        await core.db
          .withTenant({ organizationId: state.organizationId, userId: state.userId }, (tx) =>
            core.audit.record(tx, {
              action: "connector.connect_failed",
              resourceType: "mcp_server",
              resourceId: state.serverId,
              metadata: { serverId: state.serverId, code: "session_mismatch" },
            }),
          )
          .catch(() => {});
        return { status: "failed", code: "session_mismatch" };
      }
      const used = await redis.eval(CONSUME, { keys: [key], arguments: [raw] });
      if (used !== 1) return { status: "failed", code: "flow_expired" };
      if (state.status === "failed") return { status: "failed", code: state.code };
      const f = state.flow;
      const redeemed = await redeemMemberCode(core, perms, f, auth, state.code);
      if (!redeemed.ok) {
        await recordConnectFailed(core, req.log, f, redeemed.code);
        return { status: "failed", code: redeemed.code };
      }
      return { status: "connected", serverId: redeemed.serverId, accountId: redeemed.accountId };
    },
  );

  // The client ID metadata document (CIMD): its URL is the client id. Only an https instance serves one.
  app.get(
    "/connectors/oauth/client-metadata.json",
    { config: { authz: "public" }, schema: { tags, hide: true } },
    async (_req, reply) => {
      const doc = clientMetadataDocument(urls(), CONNECTOR_CLIENT_NAME);
      if (!doc) throw notFound("No client metadata document on this workspace", "not_found");
      return reply.header("cache-control", "public, max-age=300").type("application/json").send(doc);
    },
  );

  app.put(
    "/connectors/:id/secret",
    {
      ...member,
      logLevel: "info",
      schema: {
        tags,
        params: IdParams,
        body: ConnectSecretRequest,
        response: { 200: MemberConnectorSchema },
      },
    },
    async (req) => {
      const auth = authOf(req);
      const value = req.body.value.trim();
      const stored = await core.db.withTenant(tenant(req), async (tx) => {
        const server = await serverIn(tx, req.params.id, "per_member_secret", true);
        if (!value || !HEADER_VALUE_RE.test(`${server.memberHeaderPrefix ?? ""}${value}`)) {
          throw new HttpError(400, "invalid_key", "Enter your key without line breaks");
        }
        const row = await storeConnection(tx, core, {
          userId: auth.userId,
          serverId: server.id,
          // The key goes only to the URL it was entered for (CR-01).
          bundle: { kind: "secret", value, ...(server.url ? { serverUrl: server.url } : {}) },
        });
        await core.audit.record(tx, {
          action: "connector.connected",
          resourceType: "connector_connection",
          resourceId: row.id,
          metadata: { serverId: server.id, connectionId: row.id, method: "secret" },
        });
        const [tool] = await tx
          .select({ name: mcpServerTools.name })
          .from(mcpServerTools)
          .where(eq(mcpServerTools.serverId, server.id))
          .limit(1);
        return { server, row, needsProbe: tool === undefined };
      });
      if (stored.needsProbe) {
        const header = `${stored.server.memberHeaderPrefix ?? ""}${value}`;
        await probeConnector(
          core,
          { organizationId: auth.organizationId, userId: auth.userId, serverId: stored.server.id },
          {
            headerName: stored.server.memberHeaderName ?? "Authorization",
            headerValue: header,
            url: stored.server.url ?? "",
          },
        );
      }
      return memberConnectorOf(core, stored.server, stored.row);
    },
  );

  // Withdrawal (CONN-02): a member may always delete their OWN connection, even after `connector.connect` was taken
  // away (it only reduces access; the ownedAiChat precedent). Another member's row is invisible (RLS), hence 404.
  app.delete(
    "/connectors/:id/connection",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      logLevel: "info",
      schema: { tags, params: IdParams },
    },
    async (req, reply) => {
      markDecided(req);
      const auth = authOf(req);
      await core.db.withTenant(tenant(req), (tx) => serverIn(tx, req.params.id));
      const done = await disconnect(core, {
        organizationId: auth.organizationId,
        userId: auth.userId,
        serverId: req.params.id,
      });
      if (!done) throw notFound("You aren't connected to this connector", "not_connected");
      return reply.code(204).send();
    },
  );

  // An owner can retry a failed first inventory. Never expose the admin server DTO on this route.
  app.post(
    "/connectors/:id/accounts/:accountId/probe",
    {
      preHandler: [...member.preHandler],
      config: { ...member.config, rateLimit: advancedLimit("advanced-retry") },
      schema: { tags, params: IdParams.extend({ accountId: IdParams.shape.id }) },
    },
    async (req, reply) => {
      const result = await retryHostedProbe(core, authOf(req), req.params.id, req.params.accountId);
      if (!result.ok) throw new HttpError(502, "connector_unavailable", "Could not load tools. Try again.");
      return reply.code(204).send();
    },
  );

  // Settings › MCP servers "Re-probe" of a proxied connector (UI-SPEC R6; 07.14 D-05): a member-mode connector with the
  // admin's OWN connection only, an organization-account one with the organization connection Settings shows (07.40
  // review MD-03: the per-server account, else the oldest company-wide shared account, as `primaryOrgAccountKey`
  // resolves it), audited `connector.probed` with the account id, its audience and the surface.
  app.post(
    "/connectors/:id/probe",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser, perms.requirePermission("mcp.manage")],
      schema: { tags, params: IdParams, response: { 200: McpServer } },
    },
    async (req) => {
      const auth = authOf(req);
      const server = await core.db.withTenant(tenant(req), async (tx) => {
        const [row] = await tx.select().from(mcpServers).where(eq(mcpServers.id, req.params.id)).limit(1);
        if (!row || !usesConnectorProxy(row.authMode)) throw missing();
        if (isApiConnector(row.transport))
          throw conflict("API tools come from the saved version", "api_connector_managed");
        if (isProviderHostedMode(row.authMode) && !(await perms.can(req, tx, "connector.connect")))
          throw missing();
        return row;
      });
      if (isProviderHostedMode(server.authMode)) {
        await retryHostedProbe(core, auth, server.id);
        return core.db.withTenant(tenant(req), (tx) => getMcpServer(tx, server.id, mcpReadOptions(core)));
      }
      const primary = isOrgCredentialMode(server.authMode)
        ? await core.db.withTenant(tenant(req), (tx) => primaryOrgAccountKey(tx, server.id, auth.userId))
        : null;
      if (isOrgCredentialMode(server.authMode) && !primary) throw credentialError("not_connected", server);
      const key: CredentialKey = primary?.key ?? credentialKeyOf(server, auth);
      const token = await accessTokenFor(core, key).catch((err) => {
        if (err instanceof ConnectorTokenUnavailableError) {
          throw new HttpError(
            502,
            "connector_unavailable",
            "The connector's sign-in is not reachable right now.",
          );
        }
        throw err;
      });
      if (!token.ok) throw credentialError(token.reason, server);
      const probed = await probeConnector(
        core,
        { organizationId: auth.organizationId, userId: auth.userId, serverId: server.id },
        token,
      );
      return core.db.withTenant(tenant(req), async (tx) => {
        const used = primary ? { id: primary.key.accountId } : await credentialReference(tx, key);
        await core.audit.record(tx, {
          action: "connector.probed",
          resourceType: "mcp_server",
          resourceId: server.id,
          ...(probed.ok ? {} : { result: "error" as const }),
          metadata: {
            serverId: server.id,
            accountId: used?.id ?? null,
            audience: primary?.audience ?? "owner",
            surface: "settings_probe",
            ...(probed.code ? { code: probed.code } : {}),
          },
        });
        return getMcpServer(tx, req.params.id, mcpReadOptions(core));
      });
    },
  );

  registerShareRoutes(app, { core, perms, access: createConversationAccess(core) });
}

const PreviewQuery = z.object({ conversationId: IdParams.shape.id });

/**
 * Member-account shares (D-03, CONN-03): the caller's own choices only. Creating one decides the resource's permission
 * (`connector.connect` / `vault.use`) and the conversation's readability; listing and revoking touch the caller's own
 * rows only (revoking only reduces access, so it is always allowed).
 */
function registerShareRoutes(app: App, d: SharesDeps): void {
  const { core } = d;
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };

  app.get(
    "/member-account-shares",
    { ...user, schema: { tags, response: { 200: MemberAccountShareList } } },
    async (req, reply) => {
      markDecided(req);
      reply.header("cache-control", "no-store");
      const shares = await core.db.withTenant(tenant(req), (tx) => listShares(d, tx, authOf(req).userId));
      return { shares };
    },
  );

  app.get(
    "/member-account-shares/preview",
    { ...user, schema: { tags, querystring: PreviewQuery, response: { 200: ReadersPreview } } },
    async (req) =>
      core.db.withTenant(tenant(req), (tx) => previewReaders(d, req, tx, req.query.conversationId)),
  );

  app.post(
    "/member-account-shares",
    {
      ...user,
      logLevel: "info",
      schema: { tags, body: CreateMemberAccountShareRequest, response: { 201: MemberAccountShare } },
    },
    async (req, reply) => {
      const share = await core.db.withTenant(tenant(req), (tx) =>
        createShare(d, req, tx, authOf(req).userId, req.body),
      );
      reply.code(201);
      return share;
    },
  );

  app.delete(
    "/member-account-shares/:id",
    { ...user, logLevel: "info", schema: { tags, params: IdParams } },
    async (req, reply) => {
      markDecided(req);
      await core.db.withTenant(tenant(req), (tx) => revokeShare(d, tx, authOf(req).userId, req.params.id));
      return reply.code(204).send();
    },
  );
}
