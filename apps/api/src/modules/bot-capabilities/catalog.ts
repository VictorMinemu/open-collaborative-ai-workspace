import { isApiConnector, type ToolGrant } from "@ocw/contracts";
import {
  botToolGrants,
  cellPlugins,
  cellPluginTools,
  mcpServers,
  mcpServerTools,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { personalMcpActions } from "../../lib/approval-actions";
import type { CatalogSource } from "./capabilities";

/**
 * The tool catalog (BOT-10): tools discovered on the org's MCP servers and declared by its marketplace
 * plugins, plus the per-bot grants. Source metadata is untrusted (names are re-checked against the dangerous
 * list by the pure decision). Sources that are not usable are still listed, so a granted tool shows
 * `source_unavailable` instead of disappearing; uninstalled plugins are omitted.
 *
 * 07.41 review MD-05: a public-list server a member installed (`registry_name` set) was reviewed by nobody. Its tools
 * are always side-effecting (its own read-only annotation is not believed, whatever a stored row says), and its own
 * titles and descriptions are not carried: the tool name only.
 */
export async function loadCatalog(tx: Tx, { descriptions = true } = {}): Promise<CatalogSource[]> {
  const servers = await tx.select().from(mcpServers).orderBy(asc(mcpServers.name));
  // Turn checks need only names and policy flags. Leave descriptions to the editor and schemas to tool lookup.
  const serverTools = Map.groupBy(
    await tx
      .select({
        serverId: mcpServerTools.serverId,
        openclawName: mcpServerTools.openclawName,
        title: descriptions ? mcpServerTools.title : sql<null>`null`,
        description: descriptions ? mcpServerTools.description : sql<null>`null`,
        readOnly: mcpServerTools.readOnly,
        destructive: mcpServerTools.destructive,
      })
      .from(mcpServerTools)
      .orderBy(asc(mcpServerTools.openclawName)),
    (t) => t.serverId,
  );
  const plugins = await tx
    .select()
    .from(cellPlugins)
    .where(ne(cellPlugins.status, "uninstalled"))
    .orderBy(asc(cellPlugins.packageName));
  const pluginTools = await tx.select().from(cellPluginTools).orderBy(asc(cellPluginTools.name));

  const out: CatalogSource[] = [];
  for (const s of servers) {
    const unreviewed = s.registryName !== null;
    out.push({
      sourceKind: "mcp",
      sourceId: s.id,
      sourceName: s.name,
      status: s.status,
      orgEnabled: s.orgEnabled,
      personalAllowed: s.personalAllowed,
      trustedChaining: s.trustedChaining,
      authMode: s.authMode,
      personalMcpActions: personalMcpActions(s),
      ...(isApiConnector(s.transport) ? { alwaysAskWrites: true } : {}),
      tools: (serverTools.get(s.id) ?? []).map((t) => ({
        name: t.openclawName,
        title: unreviewed ? null : t.title,
        description: unreviewed ? null : t.description,
        // MCP annotations: only a read-only, non-destructive tool of a reviewed server is free of side effects.
        sideEffecting: unreviewed || !t.readOnly || t.destructive,
      })),
    });
  }
  for (const p of plugins) {
    out.push({
      sourceKind: "plugin",
      sourceId: p.id,
      sourceName: p.packageName,
      status: p.status,
      orgEnabled: p.orgEnabled,
      personalAllowed: p.personalAllowed,
      trustedChaining: p.trustedChaining,
      tools: pluginTools
        .filter((t) => t.pluginRowId === p.id)
        .map((t) => ({
          name: t.name,
          title: null,
          description: t.description,
          sideEffecting: t.sideEffecting,
        })),
    });
  }
  return out;
}

export async function loadGrants(tx: Tx, agentId: string): Promise<ToolGrant[]> {
  const rows = await tx
    .select()
    .from(botToolGrants)
    .where(eq(botToolGrants.agentId, agentId))
    .orderBy(asc(botToolGrants.toolName));
  return rows.map((r) => ({ sourceKind: r.sourceKind, sourceId: r.sourceId, tool: r.toolName }));
}

/** Every grant of the org, by agent (one query for the cell snapshot). */
export async function loadAllGrants(tx: Tx): Promise<Map<string, ToolGrant[]>> {
  const rows = await tx.select().from(botToolGrants);
  const out = new Map<string, ToolGrant[]>();
  for (const r of rows) {
    const list = out.get(r.agentId) ?? [];
    list.push({ sourceKind: r.sourceKind, sourceId: r.sourceId, tool: r.toolName });
    out.set(r.agentId, list);
  }
  return out;
}

const key = (g: ToolGrant) => `${g.sourceKind}:${g.sourceId}:${g.tool}`;

/** Replaces a bot's grant set; returns the tool names granted and revoked (for the audit). */
export async function replaceGrants(
  tx: Tx,
  agentId: string,
  grants: readonly ToolGrant[],
  actorUserId: string | null,
  source?: Pick<ToolGrant, "sourceKind" | "sourceId">,
): Promise<{ granted: string[]; revoked: string[] }> {
  const current = (await loadGrants(tx, agentId)).filter(
    (g) => !source || (g.sourceKind === source.sourceKind && g.sourceId === source.sourceId),
  );
  const wanted = new Map(grants.map((g) => [key(g), g]));
  const have = new Map(current.map((g) => [key(g), g]));
  const added = [...wanted.values()].filter((g) => !have.has(key(g)));
  const removed = [...have.values()].filter((g) => !wanted.has(key(g)));
  for (const group of Map.groupBy(removed, (g) => `${g.sourceKind}:${g.sourceId}`).values()) {
    const g = group[0];
    if (!g) continue;
    await tx
      .delete(botToolGrants)
      .where(
        and(
          eq(botToolGrants.agentId, agentId),
          eq(botToolGrants.sourceKind, g.sourceKind),
          eq(botToolGrants.sourceId, g.sourceId),
          sql`${botToolGrants.toolName} = any(${sql.param(group.map((t) => t.tool))}::text[])`,
        ),
      );
  }
  // Stay below the PostgreSQL bind parameter limit, in the same transaction.
  for (let start = 0; start < added.length; start += 1000) {
    const { organizationId } = tenantOf(tx);
    await tx.insert(botToolGrants).values(
      added.slice(start, start + 1000).map((g) => ({
        organizationId,
        agentId,
        sourceKind: g.sourceKind,
        sourceId: g.sourceId,
        toolName: g.tool,
        createdBy: actorUserId,
      })),
    );
  }
  return { granted: added.map((g) => g.tool).sort(), revoked: removed.map((g) => g.tool).sort() };
}
