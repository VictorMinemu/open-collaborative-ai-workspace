import { type CardFile, type CardListEntry, isPerMemberMode } from "@ocw/contracts";
import { connectorBotConnections, connectorConnections, mcpServers, mcpServerTools } from "@ocw/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { type CardFileProvider, type CardReader, cardMarkdown, cardTitle } from "../../lib/file-card";
import {
  effectiveTools,
  findBot,
  loadBotFacts,
  loadCatalog,
  loadGrants,
  loadPolicy,
  readCapabilities,
} from "../bot-capabilities";
import { agentResource, loadPrincipalFacts } from "../organization";
import { loadToolApprovalPolicies, resolveToolApproval } from "../tool-approval";

/** A private turn's tool set, intersected with current audience and bot grants. Never project credential rows. */
async function visible({ tx, userId, agentId, perms, req }: CardReader, only?: string) {
  const bot = await findBot(tx, agentId);
  if (!bot || bot.status === "disabled" || !(await perms.can(req, tx, "connector.connect"))) return [];
  const grants = await loadGrants(tx, agentId);
  const candidates = effectiveTools({
    scope: bot.scope,
    caps: readCapabilities(bot),
    policy: await loadPolicy(tx),
    catalog: await loadCatalog(tx),
    grants,
    humanToolAllowed: () => null,
  });
  const allowed = new Map<string, Set<string>>();
  const resource = agentResource(await loadBotFacts(tx, bot), userId);
  for (const candidate of candidates) {
    if (!candidate.effective || candidate.sourceKind !== "mcp" || (only && candidate.sourceId !== only))
      continue;
    if (
      !(await perms.can(
        req,
        tx,
        "bot.tool.use",
        { ...resource, tool: candidate.tool },
        { as: { kind: "agent", agentId, onBehalfOfUserId: userId } },
      ))
    )
      continue;
    const tools = allowed.get(candidate.sourceId) ?? new Set<string>();
    tools.add(candidate.tool);
    allowed.set(candidate.sourceId, tools);
  }
  const ids = [...allowed.keys()];
  if (!ids.length) return [];
  const servers = await tx
    .select({ id: mcpServers.id, name: mcpServers.name, url: mcpServers.url, mode: mcpServers.authMode })
    .from(mcpServers)
    .where(and(inArray(mcpServers.id, ids), sql`app.mcp_server_usable(${mcpServers.id},${userId}::uuid)`))
    .orderBy(asc(mcpServers.name));
  const fixed = await tx
    .select({ id: connectorBotConnections.serverId })
    .from(connectorBotConnections)
    .where(
      and(
        eq(connectorBotConnections.agentId, agentId),
        inArray(connectorBotConnections.serverId, ids),
        eq(connectorBotConnections.status, "connected"),
      ),
    );
  const members = await tx
    .select({
      serverId: connectorConnections.serverId,
      label: connectorConnections.label,
      isDefault: connectorConnections.isDefault,
      status: connectorConnections.status,
    })
    .from(connectorConnections)
    .where(and(eq(connectorConnections.userId, userId), inArray(connectorConnections.serverId, ids)))
    .orderBy(asc(connectorConnections.connectedAt));
  return servers.map((server) => {
    const botAccount = fixed.some((f) => f.id === server.id);
    const own = isPerMemberMode(server.mode) && !botAccount;
    const rows = own ? members.filter((m) => m.serverId === server.id) : [];
    const status = botAccount
      ? "Agent account"
      : !own
        ? "Connected"
        : !rows.length
          ? "Not connected"
          : rows.some((r) => r.status === "needs_reconnect")
            ? "Needs reconnecting"
            : rows.length > 1
              ? rows.length + " accounts"
              : "Connected";
    return {
      id: server.id,
      title: cardTitle(server.name),
      tools: allowed.get(server.id) ?? new Set<string>(),
      status,
      host: server.url ? new URL(server.url).hostname : null,
      accounts: rows.map((r) => ({ label: cardTitle(r.label), isDefault: r.isDefault })),
      organizationAccount: !own && !botAccount,
    };
  });
}
async function describeForFiles(reader: CardReader): Promise<CardListEntry[]> {
  return (await visible(reader)).map(({ id, title, status }) => ({
    id,
    title,
    kind: "connector",
    ref: { root: "connector", agentId: reader.agentId, id },
    trailing: { kind: "status", value: status },
  }));
}
async function cardOf(reader: CardReader, id: string): Promise<CardFile | null> {
  const [row] = await visible(reader, id);
  if (!row) return null;
  const { tx, userId } = reader;
  const tools = await tx
    .select({
      name: mcpServerTools.openclawName,
      read: mcpServerTools.readOnly,
      destroy: mcpServerTools.destructive,
    })
    .from(mcpServerTools)
    .where(and(eq(mcpServerTools.serverId, id), inArray(mcpServerTools.openclawName, [...row.tools])));
  const policies = await loadToolApprovalPolicies(tx, userId);
  const human = await loadPrincipalFacts(tx, { kind: "user", userId });
  const facts = { humanUserId: userId, humanUnitPaths: human.memberUnitPaths, agentUnitPath: null };
  const modes = tools.map((t) => resolveToolApproval(policies, facts, t.name)?.mode ?? "never");
  const always = modes.filter((m) => m === "always").length;
  const after = modes.filter((m) => m === "when_tainted").length;
  const destroy = tools.filter((t) => t.destroy).length;
  const read = tools.filter((t) => t.read && !t.destroy).length;
  return {
    kind: "connector",
    id,
    title: row.title,
    status: row.status,
    accounts: row.accounts,
    organizationAccount: row.organizationAccount,
    ...(row.host ? { host: row.host } : {}),
    tools: tools.length,
    asks: always + after,
    breakdown: `${tools.length} ${tools.length === 1 ? "tool" : "tools"} · ${read} read-only · ${tools.length - read - destroy} change data · ${destroy} delete data`,
    approvals: `Always asks for ${always} · after outside content for ${after} · ${tools.length - always - after} without asking`,
  };
}
export const connectorFiles: CardFileProvider = {
  describeForFiles,
  cardOf,
  async textOf(reader, id) {
    const card = await cardOf(reader, id);
    return card ? cardMarkdown(card) : null;
  },
};
