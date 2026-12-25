import {
  type ConnectorApprovalSetting,
  type ConnectorPreference,
  NamedApprovalTool,
  type PersonalRuleMode,
  type SetConnectorApproval,
} from "@ocw/contracts";
import { agents, connectorApprovalPreferences, mcpServers, mcpServerTools, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { dangerousAction, personalMcpActions } from "../../lib/approval-actions";
import { conflict, forbidden, notFound } from "../../lib/errors";
import type { AuditService } from "../audit";
import { usableMcpServerSql } from "../mcp";
import {
  type ApprovalSubject,
  guarded,
  insertPolicy,
  loadToolApprovalPolicies,
  updatePolicy,
} from "./policies";
import { asksByDefault, eligibleToolName } from "./risk";

export interface PersonalRule {
  owner: boolean;
  asksByDefault: boolean;
  destructive: boolean;
  preference: ConnectorPreference;
  version: number;
}

/** Owner choices never authorize a coworker. The personal default remains in force outside the owner's turns. */
export async function personalRulesFor(
  tx: Tx,
  s: ApprovalSubject,
  tools: readonly string[],
): Promise<Map<string, PersonalRule>> {
  const out = new Map<string, PersonalRule>();
  if (!tools.length) return out;
  const [agent] = await tx
    .select({ owner: agents.ownerUserId })
    .from(agents)
    .where(and(eq(agents.id, s.agentId), eq(agents.scope, "personal"), isNull(agents.deletedAt)))
    .limit(1);
  if (!agent) return out;
  const owner = agent.owner === s.userId;
  const catalog = await tx
    .select({
      tool: mcpServerTools.openclawName,
      name: mcpServerTools.name,
      destructive: mcpServerTools.destructive,
      readOnly: mcpServerTools.readOnly,
      authMode: mcpServers.authMode,
      transport: mcpServers.transport,
      registryName: mcpServers.registryName,
      preference: connectorApprovalPreferences.preference,
      version: connectorApprovalPreferences.version,
    })
    .from(mcpServerTools)
    .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
    .leftJoin(
      connectorApprovalPreferences,
      and(
        eq(connectorApprovalPreferences.agentId, s.agentId),
        eq(connectorApprovalPreferences.userId, s.userId),
        eq(connectorApprovalPreferences.serverId, mcpServerTools.serverId),
        eq(connectorApprovalPreferences.tool, mcpServerTools.openclawName),
      ),
    )
    .where(sql`${mcpServerTools.openclawName} = any(${sql.param([...tools])}::text[])`);
  const byName = new Map(catalog.map((r) => [r.tool, r]));
  for (const tool of tools) {
    const row = byName.get(tool);
    const destructive = !!row?.destructive;
    out.set(tool, {
      owner,
      destructive,
      // The owner's own reviewed connector asks only for what is dangerous (ADR-0125).
      asksByDefault:
        owner && row && personalMcpActions(row)
          ? dangerousAction(row.name, destructive, row.readOnly)
          : destructive || asksByDefault(tool) || tool === "ocw_http_request",
      preference: owner ? (row?.preference ?? "default") : "default",
      version: owner ? (row?.version ?? 0) : 0,
    });
  }
  return out;
}

export function personalGate(rule: PersonalRule | undefined): boolean {
  return !!rule && (rule.asksByDefault || rule.preference === "ask");
}

export function connectorSetting(
  tool: string,
  personal: PersonalRule | undefined,
  locked: boolean,
): ConnectorApprovalSetting | null {
  if (!personal?.owner || !NamedApprovalTool.safeParse(tool).success) return null;
  return {
    tool,
    preference: personal.preference,
    asksByDefault: personal.asksByDefault,
    version: personal.version,
    locked,
    mayAllow: !locked && !personal.destructive && eligibleToolName(tool) && personal.asksByDefault,
  };
}

/** The owning connector module supplies its freshly authorized sheet. Update and audit are atomic. */
export async function saveConnectorApproval(
  tx: Tx,
  audit: AuditService,
  subject: ApprovalSubject & { serverId: string },
  current: ConnectorApprovalSetting | undefined,
  change: SetConnectorApproval,
): Promise<void> {
  const { organizationId, userId } = tenantOf(tx);
  if (!current || current.tool !== change.tool || userId !== subject.userId)
    throw notFound("Connector tool not found", "connector_tool_not_found");
  if (
    change.preference !== "default" &&
    (current.locked || (change.preference === "allow" && !current.mayAllow))
  )
    throw forbidden("This choice is restricted", "approval_choice_restricted");
  if (current.version !== change.version)
    throw conflict("Reload the connector before changing its rules", "approval_preference_changed");
  const key = {
    organizationId,
    userId: subject.userId,
    agentId: subject.agentId,
    serverId: subject.serverId,
    tool: change.tool,
  };
  const [saved] =
    change.version === 0
      ? await tx
          .insert(connectorApprovalPreferences)
          .values({ ...key, preference: change.preference })
          .onConflictDoNothing()
          .returning({ version: connectorApprovalPreferences.version })
      : await tx
          .update(connectorApprovalPreferences)
          .set({ preference: change.preference, version: sql`${connectorApprovalPreferences.version}+1` })
          .where(
            and(
              eq(connectorApprovalPreferences.userId, subject.userId),
              eq(connectorApprovalPreferences.agentId, subject.agentId),
              eq(connectorApprovalPreferences.serverId, subject.serverId),
              eq(connectorApprovalPreferences.tool, change.tool),
              eq(connectorApprovalPreferences.version, change.version),
            ),
          )
          .returning({ version: connectorApprovalPreferences.version });
  if (!saved) throw conflict("Reload the connector before changing its rules", "approval_preference_changed");
  await audit.record(tx, {
    action: "approval.preference_changed",
    resourceType: "mcp_server",
    resourceId: subject.serverId,
    agentId: subject.agentId,
    metadata: { tool: change.tool, preference: change.preference, version: saved.version },
  });
}

/** Resolve names against the live connector catalog. A member can't write a rule for a hidden server. */
export async function personalTools(tx: Tx, userId: string, forServer?: string) {
  return tx
    .select({
      tool: mcpServerTools.openclawName,
      safeName: mcpServers.safeName,
      readOnly: mcpServerTools.readOnly,
      destructive: mcpServerTools.destructive,
    })
    .from(mcpServers)
    .innerJoin(mcpServerTools, eq(mcpServerTools.serverId, mcpServers.id))
    .where(and(usableMcpServerSql(userId), forServer ? eq(mcpServers.id, forServer) : undefined));
}

export async function addPersonalRule(
  tx: Tx,
  core: Core,
  userId: string,
  toolPattern: string,
  mode: PersonalRuleMode,
) {
  return guarded(() =>
    insertPolicy(tx, core.audit, userId, {
      scopeUnitId: null,
      scopeUserId: userId,
      toolPattern,
      mode,
      approverKind: "requester",
      approverUserIds: [],
    }),
  );
}

export async function bulkPersonalRules(tx: Tx, core: Core, userId: string, serverId: string) {
  const tools = await personalTools(tx, userId, serverId);
  if (!tools.length) throw notFound("Connector not found", "connector_not_found");
  const existing = new Map(
    (await loadToolApprovalPolicies(tx, userId))
      .filter((r) => r.scopeUserId === userId)
      .map((r) => [r.toolPattern, r]),
  );
  let changed = 0;
  for (const { tool, readOnly, destructive } of tools) {
    if (readOnly && !destructive) continue;
    const old = existing.get(tool);
    if (old?.mode === "always") continue;
    if (!old) await addPersonalRule(tx, core, userId, tool, "always");
    else if (
      !(await updatePolicy(tx, core.audit, userId, old, old.version, {
        mode: "always",
        approverKind: "requester",
        approverUserIds: [],
      }))
    )
      continue;
    changed++;
  }
  return { changed };
}

/** This function returns no rows to a lead, even if they manage policies on their unit. */
export async function personalCounts(tx: Tx) {
  const { rows } = await tx.execute(sql`select tool_pattern,people from app.personal_rule_counts()`);
  return Object.fromEntries(rows.map((r) => [String(r.tool_pattern), Number(r.people)]));
}
