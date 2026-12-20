import { isOrgCredentialMode, isPerMemberMode, recoveryName } from "@ocw/contracts";
import {
  connectorBotConnections as B,
  type backgroundFailures,
  connectorConnections as M,
  connectorOrgConnections as O,
  mcpServers as S,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import {
  effectiveTools,
  findBot,
  loadBotFacts,
  loadCatalog,
  loadGrants,
  loadPolicy,
  readCapabilities,
} from "../bot-capabilities";
import { agentResource, orgResource, type PermissionService } from "../organization";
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
  const memberRows = tx
    .select({
      server: M.serverId,
      id: M.id,
      status: M.status,
      usable: sql<boolean>`${isNotNull(M.secretId)}`,
    })
    .from(M)
    .where(and(eq(M.userId, userId), inArray(M.serverId, ids)))
    .orderBy(asc(M.id));
  const members = lock ? await memberRows.for("share") : await memberRows;
  const sharedRows = tx
    .select({
      server: O.serverId,
      id: O.id,
      status: O.status,
      usable: sql<boolean>`${isNotNull(O.secretId)}`,
    })
    .from(O)
    .where(inArray(O.serverId, ids))
    .orderBy(asc(O.id));
  const org = lock ? await sharedRows.for("share") : await sharedRows;
  const fixedRows = tx
    .select({
      server: B.serverId,
      id: B.id,
      status: B.status,
      agentId: B.agentId,
      usable: sql<boolean>`${isNotNull(B.secretId)}`,
    })
    .from(B)
    .where(
      and(
        inArray(B.serverId, ids),
        inArray(
          B.agentId,
          selected.map((f) => f.agentId),
        ),
      ),
    )
    .orderBy(asc(B.id));
  const fixed = lock ? await fixedRows.for("share") : await fixedRows;
  const canManage = (await perms.decide(tx, principal, "mcp.manage", orgResource())).allowed;
  const canConnect = (await perms.decide(tx, principal, "connector.connect", orgResource())).allowed;
  const catalog = await loadCatalog(tx);
  const policy = await loadPolicy(tx);
  for (const agentId of new Set(selected.map((f) => f.agentId))) {
    const bot = await findBot(tx, agentId);
    if (!bot || bot.status === "disabled") continue;
    const resource = agentResource(await loadBotFacts(tx, bot), userId);
    const grants = (await loadGrants(tx, agentId)).filter(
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
      const botAccount = fixed.find(
        (r) => r.agentId === agentId && r.server === server.id && r.status !== "pending",
      );
      const personal = f.connectionKind === "member";
      let row: (typeof members)[number] | (typeof fixed)[number] | undefined;
      if (personal && canConnect && !botAccount && isPerMemberMode(server.authMode))
        row = members.find((r) => r.server === server.id);
      else if (f.connectionKind === "organization" && canManage && isOrgCredentialMode(server.authMode))
        row = org.find((r) => r.server === server.id);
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
