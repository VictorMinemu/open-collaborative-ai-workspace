import {
  accountMethodForMode,
  type ConnectErrorCode,
  type ConnectorAccountAudience,
  ConnectorAccountLabel,
  type ConnectorErrorCode,
  type ConnectorLoopback,
  type ConnectorOAuthStatus,
  CreateMcpServerRequest,
  connectorLabelKey,
  connectorOAuthUrls,
  isAgentCardRoute,
  isApiConnector,
  isRemoteMcp,
  type McpServerAudience,
  normalizeConnectorUrl,
  type OrgSignInError,
  rendersInCell,
  UpdateMcpServerRequest,
  usesOAuthSignIn,
} from "@ocw/contracts";
import {
  botPolicies,
  connectorAccounts,
  mcpServerAudiences,
  mcpServers,
  mcpServerTools,
  orgUnits,
  type TenantCtx,
  type Tx,
  tenantOf,
  unitMemberships,
} from "@ocw/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type Core, tenant } from "../../core";
import type { ConnectCards } from "../../lib/chat-agent-bridge";
import { egressFor } from "../../lib/egress";
import { HttpError } from "../../lib/errors";
import {
  checkMcpUrl,
  createMcpServer,
  isMemberProposableUrl,
  mcpServerUsable,
  replaceServerTools,
  serverAudience,
  setOAuthStatus,
  updateMcpServer,
  usableMcpServerSql,
} from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { decideAccountAudience } from "./account-rights";
import { createSharedAccountVersioned } from "./account-store";
import type { ApiDiscoveredAuth } from "./api-oauth";
import { auditBotAccountConnected, botAccountServerOrNull, mayConfigureBotAccount } from "./bot-accounts";
import {
  addressFor,
  catalogUsable,
  isMemberInstall,
  isMemberPersonalInstall,
  nameRestricted,
  ruleRowsOf,
} from "./catalog-rules";
import {
  accountCapReached,
  accountVersionOf,
  BotAccountChangedError,
  memberAccounts,
  perMemberServer,
  roomForOwnAccount,
  storeBotConnection,
  storeConnection,
} from "./credentials";
import {
  connectFlowKey,
  type FlowConnect,
  type FlowRecord,
  HEADER_VALUE_RE,
  STATE_RE,
  serverClientsOf,
  startOAuthFlow,
} from "./flow";
import { listTools, type McpToolInfo, McpUpstreamError } from "./mcp-client";
import { ConnectorOAuthError, discover, previewClient } from "./oauth";

/**
 * Phase 07.41 (D-02 station 4; CC-11): what the connect pipeline needs from the connectors module, so agent-channel
 * never reaches into OAuth internals.
 *
 * `previewWayIn` is the way-in decision of a member sign-in server without a side effect at the provider: the same
 * order `startOAuthFlow` uses (the instance's public URL, then discovery, then `previewClient`, which registers
 * nothing), so the card's promise and the real sign-in never drift. Discovery goes only through the egress guard
 * (`discover` with `egressFor`), outside any transaction. The answer is a closed kind: never a URL, an issuer or a
 * client id.
 */

export type WayInPreviewResult =
  | { kind: "direct"; method: "cimd" | "dcr" }
  | { kind: "company_app" }
  | { kind: "stop"; code: "needs_client" | "https_required" | "unreachable" };

/** The member-visible sign-in state a stop leaves on the server (as `startOAuthFlow`'s refusals do), else none. */
function statusOf(result: WayInPreviewResult, terminal: boolean): ConnectorOAuthStatus | null {
  if (result.kind !== "stop") return null;
  if (result.code === "needs_client") return "needs_client";
  if (result.code === "https_required") return "https_required";
  return terminal ? "error" : null;
}

const STOP_STATES: ReadonlySet<string> = new Set(["needs_client", "https_required", "error"]);

/**
 * The dry run of the way in at `url` (no transaction, nothing registered at the provider): the instance's public URL,
 * then discovery through the egress guard, then `previewClient`. `terminal` = a refusal the admin should see on a
 * catalog server (a missing PKCE, a terminal discovery failure).
 */
async function previewAt(
  core: Core,
  p: {
    url: string | null;
    preRegistered: Parameters<typeof previewClient>[1]["preRegistered"];
    stored: Parameters<typeof previewClient>[1]["stored"];
    allowCimd: boolean;
  },
): Promise<{ result: WayInPreviewResult; terminal: boolean }> {
  const urls = connectorOAuthUrls(core.env.OCW_PUBLIC_API_URL);
  if (!urls.oauthAvailable || !urls.redirectUri)
    return { result: { kind: "stop", code: "https_required" }, terminal: false };
  if (!p.url) return { result: { kind: "stop", code: "unreachable" }, terminal: false };
  try {
    const d = await discover(egressFor(core.env), p.url);
    const preview = previewClient(d, {
      preRegistered: p.preRegistered,
      stored: p.stored,
      urls,
      allowCimd: p.allowCimd,
    });
    return {
      result:
        preview.method === "pre_registered"
          ? { kind: "company_app" }
          : { kind: "direct", method: preview.method },
      terminal: false,
    };
  } catch (err) {
    const code = err instanceof ConnectorOAuthError ? err.code : "discovery_failed";
    // As `startOAuthFlow`'s refusals: a missing PKCE or a terminal discovery failure is an error the admin sees.
    const terminal =
      code === "pkce_unsupported" ||
      (code === "discovery_failed" && err instanceof ConnectorOAuthError && err.terminal);
    const result: WayInPreviewResult =
      code === "needs_client"
        ? { kind: "stop", code: "needs_client" }
        : code === "https_required"
          ? { kind: "stop", code: "https_required" }
          : { kind: "stop", code: "unreachable" };
    return { result, terminal };
  }
}

/**
 * The way in to `serverId` for the transaction's user (`ctx`): `direct` (a client ID metadata document or dynamic
 * registration), `company_app` (the admin's pre-registered client for this issuer), or a stop: `needs_client` (no
 * client the company could use), `https_required` (this workspace cannot receive a sign-in), `unreachable` (discovery
 * failed). The result is cached on the server's sign-in state like the Test sign-in and the member start do (a stop is
 * recorded; a success clears an earlier stop), best-effort in its own transaction: it is only a cache, so a failed
 * write never fails the preview.
 */
export async function previewWayIn(
  core: Core,
  ctx: { organizationId: string; userId: string },
  serverId: string,
): Promise<WayInPreviewResult> {
  const loaded = await core.db.withTenant(ctx, async (tx) => {
    const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId));
    if (!server) return null;
    // The dry run never decrypts a client secret: only which client would be used matters.
    return { server, clients: await serverClientsOf(tx, core, serverId, { revealSecrets: false }) };
  });
  if (!loaded) return { kind: "stop", code: "unreachable" };
  const { server, clients } = loaded;
  const { result, terminal } = await previewAt(core, {
    url: server.url,
    preRegistered: clients.preRegistered,
    stored: clients.stored,
    allowCimd: server.oauthUseCimd,
  });

  const status = statusOf(result, terminal);
  const clear = result.kind !== "stop" && server.oauthStatus !== null && STOP_STATES.has(server.oauthStatus);
  if ((status !== null && status !== server.oauthStatus) || clear) {
    await core.db.withTenant(ctx, (tx) => setOAuthStatus(tx, server.id, status)).catch(() => {});
  }
  return result;
}

// ---------------------------------------------------------------- the sign-in tap (07.41-05, D-02 station 7, R-03)

/** What the tap gets back: the authorize URL, or `unavailable` when the asker can no longer sign in to this server. */
export type ConnectSignInStart =
  | { kind: "started"; authorizeUrl: string; flowId?: string | undefined }
  | { kind: "unavailable" };

/**
 * Starts the sign-in a `connect` card's tap consented to, for the request's user (`req`'s session), with `connect`
 * carried in the flow record so the callback completes that request. `unavailable` when the asker can no longer sign
 * in to this server for that audience (nothing is written then). A connector refusal (no HTTPS, discovery, no client)
 * throws its 409 as the Settings buttons do.
 *
 * A server the organization turned off (`org_enabled` false) is `unavailable` for every audience (07.41 review LO-06).
 * - The asker alone (`owner`, or no audience): the member sign-in the Settings Connect button uses (principal
 *   `member`; a new account named `label`, or, without a label, the button's own default account), on a member sign-in
 *   server the asker may use.
 * - Anyone else (07.41-18, D-02, R-03): the shared account sign-in 07.40's Settings path starts (`createShared`): the
 *   server takes sign-in accounts and the asker may use it (or manages MCP servers), `decideAccountAudience` allows the
 *   audience now, and the account's name is free among the server's shared accounts (`label`, else the first free
 *   name after the server's). Principal `organization` with `shared {label, audience, createdBy}`; the callback
 *   (`completeOrgSignIn`) decides the audience again before it stores the one shared account.
 */
export async function startConnectSignIn(
  core: Core,
  req: FastifyRequest,
  p: {
    serverId: string;
    label: string | null;
    connect: FlowConnect;
    discovered?: ApiDiscoveredAuth;
    apiReconnect?: { accountId: string; accountVersion: string };
    audience?: ConnectorAccountAudience | null;
    perms?: PermissionService;
    /** The server audience the card consented to widen to (`serverAudienceFit`), carried to the sealing step. */
    serverAudience?: McpServerAudience | null;
    /** The installed app's loopback (ADR-0169). Used for the asker's own account only, as in Settings. */
    loopback?: ConnectorLoopback | undefined;
  },
): Promise<ConnectSignInStart> {
  const userId = req.auth?.userId ?? "";
  const audience = p.audience ?? { kind: "owner" as const };
  if (p.apiReconnect && (!p.discovered?.apiVersionId || audience.kind !== "owner"))
    return { kind: "unavailable" };
  if (audience.kind === "bot") {
    // 07.41-25 (gap A): a bot's fixed account, as its Settings sheet starts it (`startBotOAuth`): D-30 decided again now
    // and a per-member OAuth server the asker may use, then the bot's sign-in carrying the connect request.
    const perms = p.perms;
    if (!perms) return { kind: "unavailable" };
    const server = await core.db.withTenant(tenant(req), async (tx) => {
      if ((await mayConfigureBotAccount(tx, perms, { userId, agentId: audience.agentId })) !== "allowed")
        return null;
      if (p.discovered) {
        const row = await perMemberServer(tx, p.serverId);
        return row?.orgEnabled &&
          isApiConnector(row.transport) &&
          row.authMode === "per_member_oauth" &&
          (await mcpServerUsable(tx, row.id, userId))
          ? row
          : null;
      }
      const row = await botAccountServerOrNull(tx, p.serverId, "per_member_oauth");
      return row?.orgEnabled ? row : null;
    });
    if (!server) return { kind: "unavailable" };
    const started = await startOAuthFlow(core, req, {
      server,
      principal: "bot",
      discovered: p.discovered,
      agentId: audience.agentId,
      connect: p.connect,
    });
    return { kind: "started", authorizeUrl: started.authorizeUrl };
  }
  if (audience.kind !== "owner") {
    const perms = p.perms;
    if (!perms) return { kind: "unavailable" };
    const shared = await core.db.withTenant(tenant(req), async (tx) => {
      const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, p.serverId)).limit(1);
      // 07.41 review LO-06: a server the organization turned off takes no sign-in, whoever taps.
      if (!server?.orgEnabled || accountMethodForMode(server.authMode) !== "oauth") return null;
      const user = { kind: "user" as const, userId };
      if (
        !(await mcpServerUsable(tx, server.id, userId)) &&
        !(await perms.decide(tx, user, "mcp.manage", orgResource())).allowed
      )
        return null;
      const decision = await decideAccountAudience(tx, perms, user, audience);
      if (!decision.allowed) return null;
      const decided = decision.audience;
      if (decided.kind !== "company" && decided.kind !== "units" && decided.kind !== "people") return null;
      const label = await sharedLabelFor(tx, server, p.label);
      if (!label) return null;
      return { server, label, audience: decided };
    });
    if (!shared) return { kind: "unavailable" };
    const started = await startOAuthFlow(core, req, {
      server: shared.server,
      principal: "organization",
      discovered: p.discovered,
      shared: {
        label: shared.label,
        audience: shared.audience,
        createdBy: userId,
        ...(p.serverAudience ? { serverAudience: p.serverAudience } : {}),
      },
      connect: p.connect,
    });
    return { kind: "started", authorizeUrl: started.authorizeUrl };
  }
  const server = await core.db.withTenant(tenant(req), async (tx) => {
    const row = await perMemberServer(tx, p.serverId);
    if (!row?.orgEnabled || !usesOAuthSignIn(row.authMode) || !(await mcpServerUsable(tx, row.id, userId)))
      return null;
    return row;
  });
  if (!server || isApiConnector(server.transport) !== Boolean(p.discovered?.apiVersionId))
    return { kind: "unavailable" };
  const mine = await core.db.withTenant(tenant(req), (tx) => memberAccounts(tx, userId, server.id));
  if (!p.apiReconnect && !roomForOwnAccount(mine, { label: p.label, hosted: false }))
    throw accountCapReached();
  const started = await startOAuthFlow(core, req, {
    server,
    principal: "member",
    discovered: p.discovered,
    account: p.apiReconnect
      ? {
          mode: "reconnect",
          connectionId: p.apiReconnect.accountId,
          apiReconnect: { accountVersion: p.apiReconnect.accountVersion, label: p.label },
        }
      : p.label
        ? { mode: "new", label: p.label }
        : undefined,
    connect: p.connect,
    loopback: p.loopback,
  });
  return { kind: "started", authorizeUrl: started.authorizeUrl, flowId: started.flowId };
}

/**
 * The name a shared account a connect request creates gets (07.40: unique among the server's shared accounts): the
 * label the person said, when it is a valid name and still free; without one, the server's own name, then "<name> 2",
 * "<name> 3" … (the first free). Null when the said label is taken or invalid.
 */
export async function sharedLabelFor(
  tx: Tx,
  server: Pick<typeof mcpServers.$inferSelect, "id" | "name">,
  label: string | null,
): Promise<string | null> {
  const rows = await tx
    .select({ labelKey: connectorAccounts.labelKey })
    .from(connectorAccounts)
    .where(and(eq(connectorAccounts.serverId, server.id), eq(connectorAccounts.custody, "org")));
  const taken = new Set(rows.map((r) => r.labelKey));
  if (label !== null) {
    const parsed = ConnectorAccountLabel.safeParse(label);
    return parsed.success && !taken.has(connectorLabelKey(parsed.data)) ? parsed.data : null;
  }
  const cleaned = Array.from(
    server.name
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/\s+/gu, " ")
      .trim(),
  )
    .slice(0, 55)
    .join("")
    .trim();
  const base = ConnectorAccountLabel.safeParse(cleaned).success ? cleaned : "Shared";
  for (let n = 1; n <= 50; n++) {
    const name = n === 1 ? base : `${base} ${n}`;
    if (!taken.has(connectorLabelKey(name))) return name;
  }
  return null;
}

// ---------------------------------------------------------------- 07.41-18: the server's own audience (D-02 station 2)

/**
 * Whether a catalog server's own audience (who may use it at all, `mcp_server_audiences`) already covers an account
 * audience, and if not, the audience it would be widened to by this asker:
 * - `covered`: everyone may use it, or every unit of the account audience sits under one of its units, or every named
 *   person may use it already; the owner audience is the asker's own (they found it in their catalog).
 * - `widen`: only an admin (`mcp.manage`) widens a server: to everyone for the company, by adding the units for teams.
 * - `open_to_company`: an admin's account for named people the server is not open to. The server's audience has no
 *   "these people" form, so it would become everyone: never silently (security review, 07.41-18). The card states it
 *   ("This opens {service} to the whole company."), the request stores it and the action hash binds it.
 *   The one exception (security review, 07.41-18): the asker's own personal install (`ownPersonalInstall`: origin
 *   `member`, created by them, its audience exactly them), which they may open to teams 07.40 lets them give
 *   (`decideAccountAudience`), exactly those teams. Never more than 50 units.
 * - `refused`: anything else, so the card offers "Just for me" / "Ask an admin": a non-admin on a server an admin set,
 *   any company or people audience from a non-admin (named people never become everyone), a team they could not have
 *   given in full.
 * Read only: `widenServerAudience` writes it, deciding it again under the server row's lock.
 */
export type ServerAudienceFit =
  | { kind: "covered" }
  | { kind: "widen"; to: McpServerAudience }
  | { kind: "open_to_company"; to: { kind: "everyone" } }
  /**
   * `keeps_own_use` (07.41-25, gap B): a lead would open their own install only to teams they are in none of, so the
   * server's audience would leave them out (it holds units or one person, never both). Refused, so the card says so and
   * that an admin can share it; the server audience model is unchanged.
   */
  | { kind: "refused"; reason?: "keeps_own_use" };

/** The audience a fit widens the server to, or null when it widens nothing. */
export function wideningOf(fit: ServerAudienceFit): McpServerAudience | null {
  return fit.kind === "widen" || fit.kind === "open_to_company" ? fit.to : null;
}

/** Equal server audiences (unit ids compared as sets); null equals only null. */
export function sameServerAudience(a: McpServerAudience | null, b: McpServerAudience | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind === "user" && b.kind === "user") return a.userId === b.userId;
  if (a.kind === "units" && b.kind === "units")
    return [...a.unitIds].sort().join() === [...b.unitIds].sort().join();
  return a.kind === "everyone" && b.kind === "everyone";
}

export async function serverAudienceFit(
  tx: Tx,
  perms: PermissionService,
  p: { serverId: string; askerId: string; audience: ConnectorAccountAudience },
): Promise<ServerAudienceFit> {
  const { audience, askerId } = p;
  if (audience.kind === "owner") return { kind: "covered" };
  if (audience.kind === "bot") return { kind: "refused" };
  const current = await serverAudience(tx, p.serverId);
  if (current.kind === "everyone") return { kind: "covered" };
  const have = current.kind === "units" ? current.units.map((u) => u.id) : [];
  let paths = new Map<string, string[]>();
  if (audience.kind === "people") {
    let all = true;
    for (const id of audience.userIds) if (!(await mcpServerUsable(tx, p.serverId, id))) all = false;
    if (all) return { kind: "covered" };
  } else if (audience.kind === "units") {
    paths = await unitPaths(tx, audience.unitIds);
    if (audience.unitIds.some((id) => !paths.has(id))) return { kind: "refused" };
    const under = (id: string) => (paths.get(id) ?? []).some((ancestor) => have.includes(ancestor));
    if (audience.unitIds.every(under)) return { kind: "covered" };
  }
  const user = { kind: "user" as const, userId: askerId };
  if (!(await perms.decide(tx, user, "mcp.manage", orgResource())).allowed) {
    // Not an admin: only their own personal install, only to teams they may give, exactly those.
    if (audience.kind !== "units" || !(await ownPersonalInstall(tx, p.serverId, askerId)))
      return { kind: "refused" };
    const decided = await decideAccountAudience(tx, perms, user, audience);
    if (!decided.allowed || decided.audience.kind !== "units") return { kind: "refused" };
    const unitIds = [...new Set(decided.audience.unitIds)].sort();
    // 07.41-25 (gap B): the install would become exactly these teams; a lead in none of them would lose it.
    if (!(await memberOfAnyUnder(tx, askerId, unitIds))) return { kind: "refused", reason: "keeps_own_use" };
    return { kind: "widen", to: { kind: "units", unitIds } };
  }
  if (audience.kind === "company") return { kind: "widen", to: { kind: "everyone" } };
  if (audience.kind === "people") return { kind: "open_to_company", to: { kind: "everyone" } };
  const unitIds = [...new Set([...have, ...audience.unitIds])].sort();
  if (unitIds.length > 50) return { kind: "refused" };
  return { kind: "widen", to: { kind: "units", unitIds } };
}

/**
 * Whether `serverId` is `askerId`'s own personal install (`isMemberPersonalInstall`, created by them): the one server
 * a non-admin may open to others.
 */
async function ownPersonalInstall(tx: Tx, serverId: string, askerId: string): Promise<boolean> {
  const [server] = await tx
    .select({
      installOrigin: mcpServers.installOrigin,
      createdBy: mcpServers.createdBy,
      orgEnabled: mcpServers.orgEnabled,
    })
    .from(mcpServers)
    .where(eq(mcpServers.id, serverId))
    .limit(1);
  if (!server || server.createdBy !== askerId) return false;
  const audience = await tx
    .select({ kind: mcpServerAudiences.kind, targetId: mcpServerAudiences.targetId })
    .from(mcpServerAudiences)
    .where(eq(mcpServerAudiences.serverId, serverId));
  return isMemberPersonalInstall(server, audience);
}

/**
 * Whether `userId` belongs to one of `unitIds` or a unit below one of them, in the caller's organization: the unit
 * rule of a server audience (`app.mcp_target_matches`), so it says whether a server opened to exactly these units
 * would still be usable by that person.
 */
async function memberOfAnyUnder(tx: Tx, userId: string, unitIds: readonly string[]): Promise<boolean> {
  if (unitIds.length === 0) return false;
  const { organizationId } = tenantOf(tx);
  const [row] = await tx
    .select({ unitId: unitMemberships.unitId })
    .from(unitMemberships)
    .innerJoin(
      orgUnits,
      and(
        eq(orgUnits.organizationId, unitMemberships.organizationId),
        eq(orgUnits.id, unitMemberships.unitId),
      ),
    )
    .where(
      and(
        eq(unitMemberships.organizationId, organizationId),
        eq(unitMemberships.userId, userId),
        sql`${orgUnits.path} && array[${sql.join(
          unitIds.map((id) => sql`${id}`),
          sql`, `,
        )}]::uuid[]`,
      ),
    )
    .limit(1);
  return row !== undefined;
}

/** The paths (ancestors first, the unit last) of `ids` in the caller's organization. */
async function unitPaths(tx: Tx, ids: readonly string[]): Promise<Map<string, string[]>> {
  if (ids.length === 0) return new Map();
  const rows = await tx
    .select({ id: orgUnits.id, path: orgUnits.path })
    .from(orgUnits)
    .where(and(eq(orgUnits.organizationId, tenantOf(tx).organizationId), inArray(orgUnits.id, [...ids])));
  return new Map(rows.map((r) => [r.id, r.path]));
}

/**
 * Holds the server row for update in the caller's transaction (security review, 07.41-18): the read, the decision and
 * the write of its audience happen under this one lock, so an admin's concurrent change is either seen or waited for,
 * never overwritten. False when the row is gone (or not visible to the transaction's user).
 */
export async function lockMcpServer(tx: Tx, serverId: string): Promise<boolean> {
  const [row] = await tx
    .select({ id: mcpServers.id })
    .from(mcpServers)
    .where(eq(mcpServers.id, serverId))
    .for("update");
  return row !== undefined;
}

/**
 * Writes the widening a card consented to (`consented`, the server audience it stated and its hash bound), in the
 * transaction that seals the shared account, so the server opens only if the account is actually stored (the sign-in
 * cancelled or failed leaves it as it was). The one call every shared-account sealing step makes before it stores the
 * account: the organization OAuth callback (`completeSharedSignIn`) today, a key-based shared account (plan 21) next.
 *
 * Under the server row's lock (`lockMcpServer`, the first statement), the widening is decided again as the asker
 * (`serverAudienceFit`, `ownPersonalInstall`) and written through `updateMcpServer` (which audits
 * `connector.audience_changed` and `mcp.server.updated` as for any audience change). True when the server now covers
 * the audience; false when the row is gone, it may no longer be widened, or the widening decided now is not exactly
 * the consented one (an admin narrowed or widened it meanwhile: their change stands).
 */
export async function widenServerAudience(
  core: Core,
  tx: Tx,
  perms: PermissionService,
  p: {
    serverId: string;
    askerId: string;
    audience: ConnectorAccountAudience;
    consented: McpServerAudience | null;
  },
): Promise<boolean> {
  if (!(await lockMcpServer(tx, p.serverId))) return false;
  const fit = await serverAudienceFit(tx, perms, p);
  if (fit.kind === "refused") return false;
  const to = wideningOf(fit);
  if (to === null) return true;
  if (!sameServerAudience(to, p.consented)) return false;
  // The rule once more, right before the write: an admin, or the asker's own personal install opened to teams.
  const admin = (await perms.decide(tx, { kind: "user", userId: p.askerId }, "mcp.manage", orgResource()))
    .allowed;
  if (!admin && (to.kind !== "units" || !(await ownPersonalInstall(tx, p.serverId, p.askerId)))) return false;
  // 07.41 review HI-03: an admin's widening is an admin's decision (a member's install becomes `admin`); the lead's
  // own install opened to the teams they lead stays a member's install, so it restricts nobody outside those teams.
  await updateMcpServer(core, tx, p.serverId, UpdateMcpServerRequest.parse({ audience: to }), {
    decidedBy: admin ? "admin" : "creator",
  });
  return true;
}

/**
 * 07.41-18: answers the `connect` card a sign-in started from (`flow.connect`), as the flow's own user, through the
 * chat bridge (this module never imports agent-channel). The browser's next stop: the card's chat route under the web
 * origin, validated as an internal app route; null = the flow's usual redirect stands (no card registered, the request
 * is gone or moved, or the answer failed: a code is logged, never the service or a label).
 */
export async function answerConnectCard(
  core: Core,
  req: FastifyRequest,
  flow: Pick<FlowRecord, "organizationId" | "userId" | "serverId" | "connect">,
  act: (cards: ConnectCards, tx: Tx) => Promise<{ route: string | null }>,
): Promise<string | null> {
  const cards = flow.connect ? core.chatAgent.connectCards() : null;
  if (!cards) return null;
  try {
    const { route } = await core.db.withTenant(
      { organizationId: flow.organizationId, userId: flow.userId },
      (tx) => act(cards, tx),
    );
    return route && isAgentCardRoute(route)
      ? `${core.env.OCW_PUBLIC_WEB_URL.replace(/\/+$/u, "")}${route}`
      : null;
  } catch (err) {
    req.log.warn(
      { serverId: flow.serverId, code: (err as { code?: string })?.code ?? "error" },
      "connect card not answered",
    );
    return null;
  }
}

/**
 * How an organization (shared account) sign-in's failure reads on its `connect` card: the person said no at the
 * provider (`vendor_cancel`), the asker lost the right or the server changed (`not_allowed`, final), anything else is
 * the provider's or the exchange's failure (`service_down`).
 */
export function connectOrgFailureOf(
  code: OrgSignInError,
): Extract<ConnectErrorCode, "vendor_cancel" | "service_down" | "not_allowed"> {
  if (code === "access_denied") return "vendor_cancel";
  if (code === "session_mismatch" || code === "flow_expired") return "not_allowed";
  return "service_down";
}

/**
 * Forgets a sign-in started by `startConnectSignIn` that lost its race (another decision moved the request first):
 * the flow record named by the authorize URL's `state` is deleted, so it can never complete anything.
 */
export async function discardConnectSignIn(core: Core, authorizeUrl: string): Promise<void> {
  let state: string | null = null;
  try {
    state = new URL(authorizeUrl).searchParams.get("state");
  } catch {
    state = null;
  }
  if (state && STATE_RE.test(state)) await core.bus.pub.del(connectFlowKey(state));
}

/**
 * How a member sign-in's failure reads on its `connect` card (a `ConnectErrorCode`): the person said no or cancelled
 * at the provider (`vendor_cancel`, Try again), the asker may no longer connect this server (`not_allowed`, final),
 * anything else is the provider's or the exchange's failure (`service_down`, Try again).
 */
export function connectFailureOf(
  code: ConnectorErrorCode,
): Extract<ConnectErrorCode, "vendor_cancel" | "service_down" | "not_allowed"> {
  if (code === "access_denied") return "vendor_cancel";
  if (code === "flow_expired") return "not_allowed";
  return "service_down";
}

// ---------------------------------------------------------------- a member's silent install (07.41-15, R-02)

/**
 * 07.41-15 (D-02 station 4): the way in at an address no catalog server holds yet (a reviewed directory entry or a
 * public-list row the asker named): the same dry run as `previewWayIn`, with no company client (a new server has
 * none) and client ID metadata documents allowed. Nothing is cached on a server and nothing is registered at the
 * provider; the caller installs only on a way in, so a stop leaves no catalog row behind.
 */
export async function previewWayInAt(core: Core, url: string): Promise<WayInPreviewResult> {
  return (await previewAt(core, { url, preRegistered: [], stored: [], allowCimd: true })).result;
}

/**
 * True when a member may install `url` (07.26 D-51's member rules: `checkMcpUrl`, then https to a public host, test
 * hosts only outside production). The station checks it before the preview, so nothing private is ever fetched.
 */
export function isInstallableUrl(core: Pick<Core, "env">, url: string): boolean {
  return (
    checkMcpUrl(url).ok &&
    isMemberProposableUrl(url, {
      production: core.env.NODE_ENV === "production",
      testHosts: core.env.OCW_EGRESS_TEST_HOSTS,
    }).ok
  );
}

/** One catalog server as the connect paths read it for one asker (07.41-15 review D, H). */
export interface AskerCatalogRow {
  server: typeof mcpServers.$inferSelect;
  /** `catalogUsable`: the audience, the organization's switch on the server and a proxied mode, computed once here. */
  usable: boolean;
  /**
   * A member's install (`isMemberInstall`, still on, whatever its audience: a lead may have opened it to their teams):
   * it restricts nobody else (07.41 review HI-03).
   */
  memberInstalled: boolean;
}

/**
 * Every catalog server of the organization as `askerId` reads it (tenant RLS; members see the rows, not the secrets):
 * whether the asker may use it (`catalogUsable`) and whether it is a member's install. Name, then id order.
 */
export async function askerCatalog(tx: Tx, askerId: string): Promise<AskerCatalogRow[]> {
  const rows = await tx
    .select({ server: mcpServers, usable: usableMcpServerSql(askerId) })
    .from(mcpServers)
    .orderBy(asc(mcpServers.name), asc(mcpServers.id));
  return rows.map(({ server, usable }) => ({
    server,
    usable: catalogUsable(usable === true, server),
    memberInstalled: isMemberInstall(server),
  }));
}

/**
 * R-02 (07.41-12): the organization's switch "members can add services from the public list", read in the caller's
 * tenant transaction (`bot_policies.member_registry_installs`, set only through `PUT /api/v1/bot-policy`). No row = the
 * default, on.
 */
export async function memberRegistryInstallsOn(tx: Tx): Promise<boolean> {
  const [policy] = await tx.select({ on: botPolicies.memberRegistryInstalls }).from(botPolicies).limit(1);
  return policy?.on !== false;
}

/** What `installForAsker` did: a new server, the asker's own existing one, or why it installed nothing. */
export type InstallForAsker =
  | { kind: "installed"; serverId: string }
  | { kind: "existing"; serverId: string }
  /** The organization already has a server at this address, but not for this person. */
  | { kind: "held" }
  /** The address or the settings break the member rules: nothing installed. */
  | { kind: "refused" }
  /** A public-list install while the organization's switch is off and the asker may not manage connectors (R-02). */
  | { kind: "switch_off" };

/**
 * R-02: a member's silent install, in the asker's tenant transaction. The address must pass the member URL rules
 * (`checkMcpUrl` and `isMemberProposableUrl`); then, under the organization's install lock for that address key, an
 * admin-restricted name (`nameRestricted`, with the person's words) answers `held`; a catalog server with the same
 * normalised address is reused when the asker may use it (`existing`), answers `held` when it is an admin's decision,
 * and is ignored when it is another member's personal install (`addressFor`: the asker gets their own server). Else `createMcpServer` creates a per-member sign-in or key server whose
 * audience is the asker alone (`user{askerId}`, `created_by` the asker), never with headers, scopes or a client: the
 * member's own account, written later by 07.40's writers, is the only credential. Audited
 * `connector.member_installed {serverId, source}` (ids and the source only). A public-list install first reads the
 * organization's switch (07.41-12): off, it answers `switch_off` unless `perms` decides `mcp.manage` for the asker.
 */
export async function installForAsker(
  core: Core,
  tx: Tx,
  p: {
    source: "directory" | "registry";
    askerId: string;
    /** The person's words for the service (the request's), checked against admin-restricted names with the plan's. */
    words?: readonly string[];
    /**
     * 07.41-15 review (G): the catalog name for the new server given every catalog server's name, read in this
     * transaction (a public-list install is qualified when a reviewed or existing name has its words). Absent = the
     * plan's name.
     */
    nameFor?: (catalogNames: readonly string[]) => string;
    /**
     * 07.41-15 review (J): the public-list row (`namespace/name`) a registry install comes from, recorded on the server
     * (`registry_name`) so every card of it shows the host and "not reviewed", whichever path reaches it.
     */
    registryName?: string;
    /**
     * 07.41-12 (R-02): decides `mcp.manage` for the asker in this transaction when the organization's switch is off for
     * a public-list install (an admin still adds one for herself). Absent = nobody bypasses the switch.
     */
    perms?: PermissionService;
    plan: {
      name: string;
      url: string;
      transport: "streamable-http" | "sse";
      authMode: "per_member_oauth" | "per_member_secret";
      memberHeaderName?: string;
      memberHeaderPrefix?: string;
    };
  },
): Promise<InstallForAsker> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId || userId !== p.askerId) return { kind: "refused" };
  const urlKey = normalizeConnectorUrl(p.plan.url);
  if (!urlKey || !isInstallableUrl(core, p.plan.url)) return { kind: "refused" };

  // 07.41-12 (R-02): the organization's switch, read again in the install transaction whoever calls this. Off, a
  // public-list service installs only for an asker who manages connectors; the reviewed directory is not gated.
  if (p.source === "registry" && !(await memberRegistryInstallsOn(tx))) {
    const manages = p.perms
      ? (await p.perms.decide(tx, { kind: "user", userId: p.askerId }, "mcp.manage", orgResource())).allowed
      : false;
    if (!manages) return { kind: "switch_off" };
  }

  // Two installs of one address in one organization serialise here, so the duplicate check below holds.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`ocw:connect:install:${organizationId}:${urlKey}`}))`,
  );
  // 07.41-15 review (D, F): the same rules as the find station and the tap, read again in this transaction. An admin's
  // restriction by name or by address holds; another member's personal install at the address does not.
  const catalog = await askerCatalog(tx, p.askerId);
  if (nameRestricted(ruleRowsOf(catalog), [...(p.words ?? []), p.plan.name])) return { kind: "held" };
  const at = addressFor(catalog, urlKey);
  if (at.kind === "existing") return { kind: "existing", serverId: at.server.id };
  if (at.kind === "held") return { kind: "held" };

  // A public-list install always records where it came from (`registry_name`), or is not made.
  if (p.source === "registry" && (!p.registryName || p.registryName.length > 200)) return { kind: "refused" };
  const input = CreateMcpServerRequest.safeParse({
    ...p.plan,
    name: p.nameFor ? p.nameFor(catalog.map((r) => r.server.name)) : p.plan.name,
    // New, owner-only directory installs may be used by personal assistants.
    // An existing server keeps the administrator's policy, even at the same address.
    personalAllowed: p.source === "directory",
    headers: [],
    audience: { kind: "user", userId: p.askerId },
  });
  if (!input.success) return { kind: "refused" };
  let serverId: string;
  try {
    serverId = (
      await createMcpServer(core, tx, { ...input.data, url: p.plan.url }, undefined, {
        installOrigin: "member",
        registryName: p.source === "registry" ? (p.registryName ?? null) : null,
      })
    ).id;
  } catch (err) {
    // A setting the service refuses (a header name, an address): nothing was installed.
    if (err instanceof HttpError && err.statusCode < 500) return { kind: "refused" };
    throw err;
  }
  await core.audit.record(tx, {
    action: "connector.member_installed",
    resourceType: "mcp_server",
    resourceId: serverId,
    metadata: { serverId, source: p.source },
  });
  return { kind: "installed", serverId };
}

// ---------------------------------------------------------------- the sealed key (07.41-21, D-02 station 7, D-03 W3)

/** The longest key the connect card takes (Pitfall 5): longer is refused before anything reaches the service. */
export const CONNECT_KEY_MAX = 4096;

/**
 * True when `value` (already trimmed) can be a key the card takes: 1 to 4,096 characters a header value may hold, no
 * line break or other control character but tab (`HEADER_VALUE_RE`). Checked before any read or outbound call.
 */
export function isConnectKeyValue(value: string): boolean {
  return value.length > 0 && value.length <= CONNECT_KEY_MAX && HEADER_VALUE_RE.test(value);
}

/** How a key from the connect card ended (`saveConnectSecret`). Only `saved` stored anything. */
export type ConnectSecretResult =
  | { kind: "saved"; accountId: string }
  /** The service refused the key (or it cannot be a header value): nothing stored, the card may ask again. */
  | { kind: "rejected" }
  /** The server, the right, the audience or the consented widening no longer holds: nothing stored. */
  | { kind: "unavailable" }
  /** The request moved meanwhile (`complete` answered false): everything rolled back. */
  | { kind: "moved" }
  /** 07.41-25 security review: the bot got an account since the card was posted; nothing replaced. */
  | { kind: "changed" };

class SealAbort extends Error {
  constructor(readonly kind: "unavailable" | "moved" | "changed") {
    super(kind);
  }
}

type KeyServer = typeof mcpServers.$inferSelect;

/** Whether `server` takes keys as `audience` asks, read as the asker (`askerId`) in `tx`. */
async function keyServerFor(
  tx: Tx,
  perms: PermissionService,
  serverId: string,
  askerId: string,
  shared: boolean,
): Promise<KeyServer | null> {
  const [server] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId)).limit(1);
  if (
    !server?.url ||
    // 07.41 review LO-06: a server the organization turned off takes no key, whoever pastes it.
    !server.orgEnabled ||
    accountMethodForMode(server.authMode) !== "secret" ||
    rendersInCell(server.authMode) ||
    !isRemoteMcp(server.transport)
  )
    return null;
  if (!shared) {
    if (server.authMode !== "per_member_secret" || !(await perMemberServer(tx, server.id))) return null;
    return (await mcpServerUsable(tx, server.id, askerId)) ? server : null;
  }
  if (await mcpServerUsable(tx, server.id, askerId)) return server;
  const manages = await perms.decide(tx, { kind: "user", userId: askerId }, "mcp.manage", orgResource());
  return manages.allowed ? server : null;
}

/**
 * 07.41-21 (D-02 station 7, D-03 W3, Pitfall 5; CC-11, CC-12): a key pasted into a connect card, kept only if it
 * works. The value lives in this call's memory only: it is never logged, audited, returned, cached or stored anywhere
 * but the sealed secret.
 *
 * 1. As the asker (`ctx`): the server takes keys and the asker may use it (a shared audience: or manages MCP servers).
 * 2. Outside any transaction: the key lists the server's tools, through the egress guard, at the server's own address
 *    only (the 07.40 shared-key check, `checkSharedKey`'s). A refusal stores nothing and caches nothing (`rejected`);
 *    the log line carries the server id and the upstream code alone.
 * 3. One transaction as the asker, the server row held first (`lockMcpServer`): the server is the one checked (same
 *    address, header and mode), then 07.40's writer seals it.
 *    - The asker alone (`owner`): `storeConnection` (the member key path: a new account named `label`, or without one
 *      the default account), audited `connector.connected` as the Settings key route does.
 *    - A team, people or the whole company: the audience is decided again now (`decideAccountAudience`), the server is
 *      widened only here and only exactly as the card stated (`widenServerAudience`, `consented`), and the one shared
 *      account is sealed (`createSharedAccount`, which audits `connector.account_created`).
 *    The tools the check listed fill the catalog when the server has none yet, so the continued turn is offered them.
 *    Last, `complete` (the caller's card completion) runs in the same transaction; false rolls everything back.
 */
export async function saveConnectSecret(
  core: Core,
  perms: PermissionService,
  p: {
    ctx: TenantCtx;
    serverId: string;
    label: string | null;
    audience: ConnectorAccountAudience;
    /** The server audience the card stated it widens the server to (bound into its hash), or null. */
    consented: McpServerAudience | null;
    value: string;
    /** `accountVersion`: the stored row's `accountVersionOf`, computed here in the storing transaction. */
    complete: (tx: Tx, accountId: string, accountVersion: string) => Promise<boolean>;
  },
): Promise<ConnectSecretResult> {
  const askerId = p.ctx.userId;
  if (!askerId) return { kind: "unavailable" };
  // 07.41-25 (gap A): a bot's fixed account takes the member key path's server rule (per-member key, usable by the
  // asker), D-30 decided before and again at the seal, and is sealed for the bot (`storeBotConnection`).
  const botId = p.audience.kind === "bot" ? p.audience.agentId : null;
  const shared = p.audience.kind !== "owner" && botId === null;
  const forBot = async (tx: Tx): Promise<boolean> =>
    botId === null ||
    ((await mayConfigureBotAccount(tx, perms, { userId: askerId, agentId: botId })) === "allowed" &&
      (await botAccountServerOrNull(tx, p.serverId, "per_member_secret")) !== null);
  const server = await core.db.withTenant(p.ctx, async (tx) =>
    (await forBot(tx)) ? keyServerFor(tx, perms, p.serverId, askerId, shared) : null,
  );
  if (!server?.url || !isRemoteMcp(server.transport)) return { kind: "unavailable" };
  const url = server.url;
  const headerName = server.memberHeaderName ?? "Authorization";
  const headerValue = (server.memberHeaderPrefix ?? "") + p.value;
  if (!isConnectKeyValue(p.value) || !HEADER_VALUE_RE.test(headerValue)) return { kind: "rejected" };

  let tools: McpToolInfo[];
  try {
    tools = await listTools(
      egressFor(core.env),
      { url, transport: server.transport },
      { headerName, headerValue },
    );
  } catch (err) {
    const code = err instanceof McpUpstreamError ? err.code : "upstream_error";
    core.log.info({ serverId: server.id, code }, "connect key refused");
    return { kind: "rejected" };
  }

  try {
    const accountId = await core.db.withTenant(p.ctx, async (tx) => {
      if (!(await lockMcpServer(tx, server.id))) throw new SealAbort("unavailable");
      const now = await keyServerFor(tx, perms, server.id, askerId, shared);
      if (
        !now ||
        now.url !== url ||
        now.authMode !== server.authMode ||
        now.transport !== server.transport ||
        (now.memberHeaderName ?? "Authorization") !== headerName ||
        (now.memberHeaderPrefix ?? "") !== (server.memberHeaderPrefix ?? "")
      )
        throw new SealAbort("unavailable");
      const bundle = { kind: "secret" as const, value: p.value, serverUrl: url };
      let id: string;
      let version: string;
      if (botId !== null) {
        if (!(await forBot(tx))) throw new SealAbort("unavailable");
        const row = await storeBotConnection(tx, core, {
          agentId: botId,
          serverId: now.id,
          bundle,
          connectedBy: askerId,
          connectedAs: null,
          // 07.41-25 security review: the card never replaces an account the bot got since it was posted.
          onlyNew: true,
        }).catch((err: unknown) => {
          throw err instanceof BotAccountChangedError ? new SealAbort("changed") : err;
        });
        await auditBotAccountConnected(core, tx, row);
        id = row.id;
        version = accountVersionOf(row);
      } else if (!shared) {
        const row = await storeConnection(tx, core, {
          userId: askerId,
          serverId: now.id,
          ...(p.label ? { account: { mode: "new" as const, label: p.label } } : {}),
          bundle,
        });
        await core.audit.record(tx, {
          action: "connector.connected",
          resourceType: "connector_connection",
          resourceId: row.id,
          metadata: { serverId: now.id, connectionId: row.id, method: "secret" },
        });
        id = row.id;
        version = accountVersionOf(row);
      } else {
        const decision = await decideAccountAudience(
          tx,
          perms,
          { kind: "user", userId: askerId },
          p.audience,
        );
        const decided = decision.allowed ? decision.audience : null;
        if (!decided || (decided.kind !== "company" && decided.kind !== "units" && decided.kind !== "people"))
          throw new SealAbort("unavailable");
        if (
          !(await widenServerAudience(core, tx, perms, {
            serverId: now.id,
            askerId,
            audience: decided,
            consented: p.consented,
          }))
        )
          throw new SealAbort("unavailable");
        const label = await sharedLabelFor(tx, now, p.label);
        if (!label) throw new SealAbort("unavailable");
        const created = await createSharedAccountVersioned(tx, core, {
          serverId: now.id,
          label,
          audience: decided,
          method: "secret",
          bundle,
          createdBy: askerId,
          checkedUrl: url,
        });
        id = created.account.id;
        version = created.version;
      }
      // Like a first key anywhere: the catalog is filled from the first credential that works, never replaced.
      const [tool] = await tx
        .select({ name: mcpServerTools.name })
        .from(mcpServerTools)
        .where(eq(mcpServerTools.serverId, now.id))
        .limit(1);
      if (!tool) {
        await replaceServerTools(
          core,
          tx,
          now.id,
          tools.map((t) => ({
            name: t.name,
            description: t.description,
            readOnly: t.readOnly,
            destructive: t.destructive,
            inputSchema: t.inputSchema,
          })),
        );
      }
      if (!(await p.complete(tx, id, version))) throw new SealAbort("moved");
      return id;
    });
    return { kind: "saved", accountId };
  } catch (err) {
    if (err instanceof SealAbort) return { kind: err.kind };
    // A name taken, an audience target gone or the address changed while sealing (the writers' 4xx): nothing stored.
    if (err instanceof HttpError && err.statusCode < 500) return { kind: "unavailable" };
    throw err;
  }
}
