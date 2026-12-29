import { isOrgCredentialMode, isPerMemberMode, recoveryName } from "@ocw/contracts";
import { connectorAccounts as A, type backgroundFailures, mcpServers as S, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import {
  effectiveTools,
  findBot,
  grantsInEffect,
  loadBotFacts,
  loadCatalog,
  loadPolicy,
  readCapabilities,
} from "../bot-capabilities";
import { agentResource, orgResource, type PermissionService } from "../organization";
import { decideAccountManage } from "./account-rights";
import { accountAudienceOf } from "./account-store";
import { botAccountRights } from "./bot-accounts";

type Failure = typeof backgroundFailures.$inferSelect;
type Connection = { kind: "member" | "manager"; serverId: string; label: string; connected: boolean };

/** Re-evaluate the affected principal and tool layer without unsealing anything.
 * Only the failed account may repair that identity. Changing a connector's
 * auth mode or switching to a bot account therefore invalidates an old link. */
export async function recoveryConnections(
  tx: Tx,
  perms: PermissionService,
  failures: readonly Failure[],
  lock = false,
) {
  const { userId } = tenantOf(tx);
  const result = new Map<string, Connection>();
  if (!userId) return result;
  const selected = failures.filter((f) => f.userId === userId && f.serverId && f.connectionId);
  const ids = [...new Set(selected.flatMap((f) => (f.serverId ? [f.serverId] : [])))];
  if (!ids.length) return result;
  const principal = { kind: "user", userId } as const;
  const servers = tx
    .select({ id: S.id, authMode: S.authMode, name: S.name })
    .from(S)
    .where(and(inArray(S.id, ids), eq(S.orgEnabled, true)))
    .orderBy(asc(S.id));
  const registry = lock ? await servers.for("share") : await servers;
  // One read of the one account table (07.40 D-04, D-05): the failed accounts by their exact ids, plus the affected
  // bots' own accounts (a bot account on the server supersedes a member's link). Member accounts other than the caller's
  // are invisible (owner-only RLS), and each failure is matched below by id, custody, owner or bot.
  const accountRows = tx
    .select({
      server: A.serverId,
      id: A.id,
      custody: A.custody,
      ownerUserId: A.ownerUserId,
      agentId: A.agentId,
      audienceKind: A.audienceKind,
      status: A.status,
      usable: sql<boolean>`${isNotNull(A.secretId)}`,
    })
    .from(A)
    .where(
      and(
        inArray(A.serverId, ids),
        or(
          inArray(
            A.id,
            selected.flatMap((f) => (f.connectionId ? [f.connectionId] : [])),
          ),
          and(
            eq(A.custody, "bot"),
            inArray(
              A.agentId,
              selected.map((f) => f.agentId),
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(A.id));
  const accounts = lock ? await accountRows.for("share") : await accountRows;
  const canManage = (await perms.decide(tx, principal, "mcp.manage", orgResource())).allowed;
  const canConnect = (await perms.decide(tx, principal, "connector.connect", orgResource())).allowed;
  const catalog = await loadCatalog(tx);
  const policy = await loadPolicy(tx);
  for (const agentId of new Set(selected.map((f) => f.agentId))) {
    const bot = await findBot(tx, agentId);
    if (!bot || bot.status === "disabled") continue;
    const resource = agentResource(await loadBotFacts(tx, bot), userId);
    const grants = (await grantsInEffect(tx, bot, userId, catalog)).filter(
      (g) => g.sourceKind === "mcp" && ids.includes(g.sourceId),
    );
    const allowed = new Set<string>();
    for (const g of grants) {
      const tool = { ...resource, tool: g.tool };
      if (
        (
          await perms.decide(
            tx,
            { kind: "agent", agentId, onBehalfOfUserId: userId },
            "bot.tool.use",
            tool,
            tool,
          )
        ).allowed
      )
        allowed.add(g.tool);
    }
    const effective = effectiveTools({
      scope: bot.scope,
      caps: readCapabilities(bot),
      catalog,
      policy,
      grants,
      humanToolAllowed: (t) => allowed.has(t),
    });
    for (const f of selected) {
      if (f.agentId !== agentId) continue;
      const server = registry.find((r) => r.id === f.serverId);
      if (
        !server ||
        !effective.some((t) => t.effective && t.sourceKind === "mcp" && t.sourceId === server.id)
      )
        continue;
      const botAccount = accounts.find(
        (r) =>
          r.custody === "bot" && r.agentId === agentId && r.server === server.id && r.status !== "pending",
      );
      // The failed account itself, by its exact id on this server: never a replacement or another account.
      const failed = accounts.find((r) => r.id === f.connectionId && r.server === server.id);
      const personal = f.connectionKind === "member";
      let row: (typeof accounts)[number] | undefined;
      if (
        personal &&
        canConnect &&
        !botAccount &&
        isPerMemberMode(server.authMode) &&
        failed?.custody === "member" &&
        failed.ownerUserId === userId
      )
        row = failed;
      else if (
        f.connectionKind === "organization" &&
        failed?.custody === "org" &&
        (isOrgCredentialMode(server.authMode)
          ? canManage
          : // 07.40 review MD-05: a shared organization-held account on a per-member server is repaired by whoever may
            // manage that account (its audience decided by the one rule), never by every admin of the mode.
            isPerMemberMode(server.authMode) &&
            (await decideAccountManage(tx, perms, principal, await accountAudienceOf(tx, failed))).allowed)
      )
        row = failed;
      else if (
        f.connectionKind === "bot" &&
        isPerMemberMode(server.authMode) &&
        (await botAccountRights(tx, perms, { userId, agentId }))?.refused === null
      )
        row = botAccount;
      if (!row || row.id !== f.connectionId) continue;
      const label = recoveryName.safeParse(server.name);
      result.set(f.id, {
        kind: personal ? "member" : "manager",
        serverId: server.id,
        label: label.success ? label.data : "Connection",
        connected: row.status === "connected" && row.usable,
      });
    }
  }
  return result;
}
