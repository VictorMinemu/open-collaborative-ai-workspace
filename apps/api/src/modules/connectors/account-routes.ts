import {
  ConnectorAccountAccessRevoke,
  type ConnectorAccountAudience,
  ConnectorAccountAudienceChange,
  ConnectorAccountEntry,
  ConnectorAccountRemoved,
  ConnectorWhoCanUse,
  Id,
  IdParams,
} from "@ocw/contracts";
import { connectorAccounts, mcpServers, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { markDecided } from "../../authz";
import { type App, authOf, type Core, tenant } from "../../core";
import { conflict, HttpError } from "../../lib/errors";
import { mcpServerUsable } from "../mcp";
import { orgResource, type PermissionService } from "../organization";
import { type AccountAudienceDecision, decideAccountManage, decideAudienceChange } from "./account-rights";
import {
  accountAudienceOf,
  accountEntryFor,
  accountInAudience,
  changeAccountAudience,
  disconnectSharedAccount,
  isSharedAccount,
  revokeAccountTarget,
  revokeSharedGrant,
  whoCanUse,
} from "./account-store";
import { disconnectBotAccount, mayConfigureBotAccount } from "./bot-accounts";
import { disconnect, disconnectOrg, missingAccount } from "./credentials";

/**
 * Phase 07.40-16 (D-02, D-06, R-03, R-04, R-07; CC-02, CC-06): the manage surface of connector accounts that 07.41
 * builds on, under `/api/v1`.
 *
 * - `PUT /connector-accounts/:accountId/audience`: re-targets a shared account (company ↔ units ↔ people).
 * - `DELETE /connector-accounts/:accountId/audience/:kind/:targetId`: removes one unit or person, never the last.
 * - `DELETE /connector-accounts/:accountId`: disconnects any account.
 * - `GET /connectors/:id/who`: who can use the server's accounts, as this viewer may see it.
 *
 * Each write loads the account in the caller's tenant transaction (404 `account_not_found` for one they cannot see:
 * another tenant's, another person's personal account, an account of a server they may neither use nor manage, a shared
 * account they neither use, created nor manage), decides the current audience (and the new one) with the one decision
 * (`decideAccountManage`, `decideAudienceChange`), then writes and audits in the same transaction. A personal account
 * keeps its owner's rules, a bot's account D-30's, and the organization's primary account (AAD form 3) the organization
 * disconnect: they are never re-targeted (409 `audience_fixed`), and their disconnects are today's functions with their
 * audits. Answers are `no-store`; none carries a secret reference, an issuer, scopes or another person's label.
 */

/** Manage writes per person per minute: a disconnect may reach a provider (revocation). */
const MANAGE_WRITES_PER_MINUTE = 30;

type AccountRow = typeof connectorAccounts.$inferSelect;
type Principal = { kind: "user"; userId: string };

/** The decision's own status and code (403 carries the resolver's reason), never a route-made refusal. */
function refuseUnless(decision: AccountAudienceDecision): ConnectorAccountAudience {
  if (decision.allowed) return decision.audience;
  const { status, code, denial } = decision.refusal;
  throw new HttpError(status, code, "You cannot change who uses this account", denial);
}

const fixed = () => conflict("This account keeps its audience", "audience_fixed");

/**
 * The account `accountId` names, if the caller may see it (else 404 `account_not_found`): read in their tenant (RLS
 * hides every other person's personal account), on a server they may use or manage, and for a shared account only when
 * they are in its audience, created it or may manage it; a bot's account when they may read the bot. With `lock`, a
 * shared account sealed since 07.40 is held (`for update`) until commit, so a refresh or a second change waits.
 */
async function visibleAccount(
  tx: Tx,
  perms: PermissionService,
  principal: Principal,
  accountId: string,
  lock: boolean,
): Promise<AccountRow> {
  const { userId } = principal;
  const [row] = await tx.select().from(connectorAccounts).where(eq(connectorAccounts.id, accountId)).limit(1);
  if (!row) throw missingAccount();
  const [server] = await tx
    .select({ id: mcpServers.id })
    .from(mcpServers)
    .where(eq(mcpServers.id, row.serverId))
    .limit(1);
  if (
    !server ||
    (!(await mcpServerUsable(tx, server.id, userId)) &&
      !(await perms.decide(tx, principal, "mcp.manage", orgResource())).allowed)
  )
    throw missingAccount();
  if (row.custody === "member") {
    if (row.ownerUserId !== userId) throw missingAccount();
  } else if (row.custody === "bot") {
    if (
      !row.agentId ||
      (await mayConfigureBotAccount(tx, perms, { userId, agentId: row.agentId })) === "not_found"
    )
      throw missingAccount();
  } else if (
    row.createdBy !== userId &&
    !(await accountInAudience(tx, { accountId: row.id, userId })) &&
    !(await decideAccountManage(tx, perms, principal, await accountAudienceOf(tx, row))).allowed
  ) {
    throw missingAccount();
  }
  if (!lock || !isSharedAccount(row)) return row;
  const [held] = await tx
    .select()
    .from(connectorAccounts)
    .where(eq(connectorAccounts.id, row.id))
    .for("update");
  if (!held) throw missingAccount();
  return held;
}

/** The changed account as the caller now sees it. */
async function changedEntry(tx: Tx, perms: PermissionService, userId: string, accountId: string) {
  const account = await accountEntryFor(tx, perms, userId, accountId);
  if (!account) throw missingAccount();
  return { account };
}

export function registerAccountManageRoutes(app: App, core: Core, perms: PermissionService) {
  const tags = ["connectors"];
  // A fresh array and config per route: the rate-limit plugin appends its hook to the route's own array.
  const write = () => ({
    logLevel: "info" as const,
    preHandler: [core.identity.requireUser],
    config: {
      authz: "user" as const,
      rateLimit: {
        max: MANAGE_WRITES_PER_MINUTE,
        timeWindow: "1 minute",
        hook: "preHandler" as const,
        keyGenerator: (r: FastifyRequest) => `account-manage:${r.auth?.userId ?? r.ip}`,
      },
    },
  });
  const accountParams = z.strictObject({ accountId: Id });
  const ChangedAccount = z.strictObject({ account: ConnectorAccountEntry });

  // Re-target a shared account (R-03): the current audience and the new one are both decided.
  app.put(
    "/connector-accounts/:accountId/audience",
    {
      ...write(),
      schema: {
        tags,
        params: accountParams,
        body: ConnectorAccountAudienceChange,
        response: { 200: ChangedAccount },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = authOf(req);
      const principal: Principal = { kind: "user", userId };
      const answer = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await visibleAccount(tx, perms, principal, req.params.accountId, true);
        if (!isSharedAccount(row)) throw fixed();
        const from = await accountAudienceOf(tx, row);
        const to = refuseUnless(await decideAudienceChange(tx, perms, principal, from, req.body));
        if (to.kind !== "company" && to.kind !== "units" && to.kind !== "people") throw fixed();
        await changeAccountAudience(tx, core, { row, from, to, changedBy: userId });
        return changedEntry(tx, perms, userId, row.id);
      });
      markDecided(req);
      return answer;
    },
  );

  // Remove one unit or person from a shared account's audience; the last one stays (T-07.40-16-05).
  app.delete(
    "/connector-accounts/:accountId/audience/:kind/:targetId",
    {
      ...write(),
      schema: {
        tags,
        params: z.strictObject({ accountId: Id, ...ConnectorAccountAccessRevoke.shape }),
        response: { 200: ChangedAccount },
      },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = authOf(req);
      const principal: Principal = { kind: "user", userId };
      const { accountId, kind, targetId } = req.params;
      const answer = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await visibleAccount(tx, perms, principal, accountId, true);
        if (!isSharedAccount(row)) throw fixed();
        const from = await accountAudienceOf(tx, row);
        refuseUnless(await decideAccountManage(tx, perms, principal, from));
        const targets =
          kind === "unit" && from.kind === "units"
            ? from.unitIds
            : kind === "user" && from.kind === "people"
              ? from.userIds
              : [];
        if (!targets.includes(targetId))
          throw new HttpError(404, "target_not_found", "Not in this account's audience");
        const rest = targets.filter((id) => id !== targetId);
        if (rest.length === 0)
          throw conflict(
            "An account keeps at least one team or person; disconnect it instead",
            "audience_empty",
          );
        const remaining: ConnectorAccountAudience =
          from.kind === "units" ? { kind: "units", unitIds: rest } : { kind: "people", userIds: rest };
        // The narrowed audience is decided too: one with only gone targets left is decided like the company.
        refuseUnless(await decideAccountManage(tx, perms, principal, remaining));
        await revokeAccountTarget(tx, core, { row, kind, targetId });
        return changedEntry(tx, perms, userId, row.id);
      });
      markDecided(req);
      return answer;
    },
  );

  // Disconnect any account: a shared one here; personal, bot and the primary organization account through today's.
  app.delete(
    "/connector-accounts/:accountId",
    { ...write(), schema: { tags, params: accountParams, response: { 200: ConnectorAccountRemoved } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { organizationId, userId } = authOf(req);
      const principal: Principal = { kind: "user", userId };
      const found = await core.db.withTenant(tenant(req), async (tx) => {
        const row = await visibleAccount(tx, perms, principal, req.params.accountId, true);
        if (row.custody === "member" || row.custody === "bot") return { row, grant: null, done: false };
        refuseUnless(await decideAccountManage(tx, perms, principal, await accountAudienceOf(tx, row)));
        if (!isSharedAccount(row)) return { row, grant: null, done: false };
        return { row, grant: await disconnectSharedAccount(tx, core, row), done: true };
      });
      const { row } = found;
      let defaultAccountId: string | null = null;
      if (found.done) {
        // After the commit, best effort: the account is gone whatever the issuer answers.
        await revokeSharedGrant(core, row.serverId, found.grant);
      } else if (row.custody === "member") {
        // The owner's own Disconnect (`connector.disconnected`): revoked at the provider, shares revoked.
        const done = await disconnect(core, {
          organizationId,
          userId,
          serverId: row.serverId,
          connectionId: row.id,
        });
        if (!done) throw missingAccount();
        defaultAccountId = done.defaultAccountId;
      } else if (row.custody === "bot" && row.agentId) {
        // D-30 decided again inside (`connector.bot_account_disconnected`).
        await disconnectBotAccount(core, perms, {
          organizationId,
          userId,
          agentId: row.agentId,
          serverId: row.serverId,
        });
      } else {
        // The organization's primary account (AAD form 3): the organization disconnect (`connector.org_disconnected`).
        const done = await disconnectOrg(core, {
          organizationId,
          serverId: row.serverId,
          actingUserId: userId,
          accountId: row.id,
        });
        if (!done) throw missingAccount();
      }
      markDecided(req);
      return { defaultAccountId };
    },
  );

  // "Who can use X" (R-04, R-07): what this viewer may see of the server's accounts.
  app.get(
    "/connectors/:id/who",
    {
      config: { authz: "user" as const },
      preHandler: [core.identity.requireUser],
      schema: { tags, params: IdParams, response: { 200: ConnectorWhoCanUse } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = authOf(req);
      const answer = await core.db.withTenant(tenant(req), (tx) =>
        whoCanUse(tx, perms, { userId, serverId: req.params.id }),
      );
      markDecided(req);
      return answer;
    },
  );
}
