import {
  ConnectorNotes,
  ConnectorNotesPut,
  ConnectorSheet,
  detectSensitive,
  IdParams,
  isApiConnector,
  type ToolModeRow,
} from "@ocw/contracts";
import {
  agents,
  connectorMemberNotes,
  mcpServers,
  mcpServerTools,
  orgUnits,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { type App, authOf, type Core, tenant } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import { grantsInEffect, loadCatalog } from "../bot-capabilities";
import { mcpServerUsable } from "../mcp";
import { loadPrincipalFacts, orgResource, type PermissionService, unitResource } from "../organization";
import { loadToolApprovalPolicies, resolveToolApproval } from "../tool-approval";
import { accountDto } from "./accounts";
import { memberAccounts } from "./credentials";

const missing = () => notFound("Connector not found", "connector_not_found");
async function notesOf(tx: Tx, userId: string, serverId: string) {
  const [row] = await tx
    .select({ text: connectorMemberNotes.body, version: connectorMemberNotes.version })
    .from(connectorMemberNotes)
    .where(and(eq(connectorMemberNotes.userId, userId), eq(connectorMemberNotes.serverId, serverId)));
  return row ?? null;
}

/** RLS is an additional owner check. Restrict the list to the final (skill-narrowed) offer. */
export async function connectorNotesFor(tx: Tx, userId: string, tools: readonly string[]) {
  const offered = tools.filter((t) => /^m[0-9a-f]{8}__/u.test(t));
  if (!offered.length) return [];
  const serverIds = tx
    .select({ id: mcpServerTools.serverId })
    .from(mcpServerTools)
    .where(sql`${mcpServerTools.openclawName} = any(${sql.param(offered)}::text[])`);
  return tx
    .select({ serverId: mcpServers.id, serverName: mcpServers.name, text: connectorMemberNotes.body })
    .from(connectorMemberNotes)
    .innerJoin(mcpServers, eq(mcpServers.id, connectorMemberNotes.serverId))
    .where(
      and(
        eq(connectorMemberNotes.userId, userId),
        inArray(mcpServers.id, serverIds),
        sql`length(btrim(${connectorMemberNotes.body}))>0`,
      ),
    )
    .orderBy(asc(mcpServers.name), asc(mcpServers.id))
    .limit(8);
}
async function sheetBots(
  tx: Tx,
  userId: string,
  serverId: string,
  editable: boolean,
  tools: ConnectorSheet["tools"],
): Promise<ConnectorSheet["bots"]> {
  const rows = await tx
    .select()
    .from(agents)
    .where(and(eq(agents.scope, "personal"), eq(agents.ownerUserId, userId), isNull(agents.deletedAt)))
    .orderBy(asc(agents.name));
  if (!rows.length) return [];
  // What each assistant may use now: a default (ADR-0118, ADR-0182) is never a stored grant.
  const catalog = await loadCatalog(tx, { descriptions: false });
  const inEffect = new Map<string, Set<string>>();
  for (const bot of rows) {
    const grants = await grantsInEffect(tx, bot, userId, catalog);
    inEffect.set(
      bot.id,
      new Set(grants.filter((g) => g.sourceKind === "mcp" && g.sourceId === serverId).map((g) => g.tool)),
    );
  }
  const bots = rows.map((b) => ({ agentId: b.id, name: b.name }));
  return bots.map((b) => {
    const set = inEffect.get(b.agentId) ?? new Set<string>();
    const on = tools.filter((t) => set.has(t.tool)).length;
    const read = tools.every((t) => set.has(t.tool) === (t.readOnly && !t.destructive));
    return {
      ...b,
      emoji: null,
      on,
      total: tools.length,
      level: on === 0 ? "off" : on === tools.length ? "all" : read ? "read" : "custom",
      canEdit: editable,
    };
  });
}

/** The sheet never exposes headers, tokens, account ids of others or any upstream error text. */
export function registerConnectorSheetRoutes(app: App, core: Core, perms: PermissionService) {
  const own = { config: { authz: "user" as const }, preHandler: core.identity.requireUser };
  const tags = ["connectors"];
  app.get(
    "/connectors/:id",
    { ...own, schema: { tags, params: IdParams, response: { 200: ConnectorSheet } } },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = authOf(req);
      const serverId = req.params.id;
      return core.db.withTenant(tenant(req), async (tx): Promise<ConnectorSheet> => {
        const usable =
          (await perms.can(req, tx, "connector.connect")) && (await mcpServerUsable(tx, serverId, userId));
        const accounts = (await memberAccounts(tx, userId, serverId)).map(accountDto);
        if (!usable && !accounts.length) throw missing();
        const [row] = await tx.select().from(mcpServers).where(eq(mcpServers.id, serverId));
        if (!row) throw missing();
        const server = {
          id: serverId,
          name: row.name,
          safeName: row.safeName,
          enabled: row.orgEnabled,
          host: usable && row.url ? new URL(row.url).host : null,
          mode: row.authMode,
          ...(isApiConnector(row.transport) ? { api: true as const } : {}),
          status: row.status,
          checkedAt: row.probedAt ? new Date(row.probedAt).toISOString() : null,
          ...(row.status === "error" ? { lastError: "The last connection test failed." } : {}),
          accountChoice: row.accountChoice,
        };
        if (!usable) return { server, usable, accounts, tools: [], modes: [], bots: [], notes: null };
        const tools = await tx
          .select({
            name: mcpServerTools.name,
            tool: mcpServerTools.openclawName,
            description: mcpServerTools.description,
            readOnly: mcpServerTools.readOnly,
            destructive: mcpServerTools.destructive,
          })
          .from(mcpServerTools)
          .where(eq(mcpServerTools.serverId, serverId))
          .orderBy(asc(mcpServerTools.name));
        const rules = await loadToolApprovalPolicies(tx, userId);
        const human = await loadPrincipalFacts(tx, { kind: "user", userId });
        const facts = { humanUserId: userId, humanUnitPaths: human.memberUnitPaths, agentUnitPath: null };
        const units = await tx
          .select({ id: orgUnits.id, path: orgUnits.path, name: orgUnits.name })
          .from(orgUnits);
        const admin = await perms.can(req, tx, "tool_approval.manage", orgResource());
        const canEdit =
          admin || (await perms.filter(req, tx, units, "tool_approval.manage", unitResource)).length > 0;
        const modes = tools.map(({ tool }): ToolModeRow => {
          const r = resolveToolApproval(rules, facts, tool);
          const inherited =
            resolveToolApproval(
              rules.filter((r) => !r.scopeUserId),
              facts,
              tool,
            )?.mode ?? "never";
          const own = rules.find((p) => p.scopeUserId === userId && p.toolPattern === tool);
          const origin: ToolModeRow["origin"] = !r
            ? { kind: "none" }
            : r.scopeUserId
              ? { kind: "user" }
              : r.scopeUnitId
                ? { kind: "unit", unitName: units.find((u) => u.id === r.scopeUnitId)?.name ?? "Team" }
                : { kind: "company" };
          return {
            tool,
            effective: r?.mode ?? "never",
            inherited,
            origin,
            canEdit,
            ...(own && own.mode !== "never"
              ? { personal: own.mode, personalRule: { id: own.id, version: own.version } }
              : {}),
          };
        });
        const people = admin
          ? await tx.execute(sql`select app.connector_rule_people(${serverId}::uuid) as people`)
          : null;
        const personalRuleCounts = Number(people?.rows[0]?.people ?? 0);
        return {
          server,
          usable,
          accounts,
          tools,
          modes,
          ...(admin ? { personalRuleCounts } : {}),
          bots: await sheetBots(tx, userId, serverId, row.orgEnabled && row.personalAllowed, tools),
          notes: await notesOf(tx, userId, serverId),
        };
      });
    },
  );
  app.put(
    "/connectors/:id/notes",
    {
      ...own,
      preHandler: [core.identity.requireUser, perms.requirePermission("connector.connect")],
      schema: { tags, params: IdParams, body: ConnectorNotesPut, response: { 200: ConnectorNotes } },
    },
    async (req, reply) => {
      reply.header("cache-control", "no-store");
      const { userId } = authOf(req);
      const serverId = req.params.id;
      const { text, ifVersion } = req.body;
      return core.db.withTenant(tenant(req), async (tx) => {
        if (!(await mcpServerUsable(tx, serverId, userId))) throw missing();
        if (Buffer.byteLength(text) > 2048)
          throw new HttpError(413, "notes_too_long", "Notes can be up to 2 KB.");
        if (detectSensitive(text).findings.some((f) => f.severity === "block"))
          throw new HttpError(422, "notes_secret", "Notes can't contain passwords or keys.");
        const { organizationId } = tenantOf(tx);
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${"connector.notes:" + organizationId + ":" + userId + ":" + serverId},0))`,
        );
        const version = (await notesOf(tx, userId, serverId))?.version ?? 0;
        if (version !== ifVersion)
          throw new HttpError(409, "version_conflict", "These notes changed. Reload before saving.", {
            currentVersion: version,
          });
        await tx
          .insert(connectorMemberNotes)
          .values({ organizationId, userId, serverId, body: text, version: version + 1 })
          .onConflictDoUpdate({
            target: [
              connectorMemberNotes.organizationId,
              connectorMemberNotes.userId,
              connectorMemberNotes.serverId,
            ],
            set: { body: text, version: version + 1, updatedAt: sql`now()` },
          });
        await core.audit.record(tx, {
          action: "connector.notes_saved",
          resourceType: "mcp_server",
          resourceId: serverId,
          metadata: { serverId, userId },
        });
        return { text, version: version + 1 };
      });
    },
  );
}
