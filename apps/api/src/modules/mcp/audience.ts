import type { McpAudienceView, McpServerAudience } from "@ocw/contracts";
import { mcpServerAudiences, mcpServers, orgMembers, orgUnits, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { notFound } from "../../lib/errors";

/** Use the same function for direct grants, descendants and unrestricted servers, for every credential mode. */
export const usableMcpServerSql = (userId: string) =>
  sql<boolean>`app.mcp_server_usable(${mcpServers.id}, ${userId}::uuid)`;
export async function mcpServerUsable(tx: Tx, serverId: string, userId: string) {
  const answer = await tx.execute(
    sql`select app.mcp_server_usable(${serverId}::uuid,${userId}::uuid) as allowed`,
  );
  return answer.rows[0]?.allowed === true;
}

const targets = (audience: McpServerAudience) =>
  audience.kind === "user"
    ? [audience.userId]
    : audience.kind === "units"
      ? [...audience.unitIds].sort()
      : [];
const targetKind = (input: McpServerAudience) =>
  input.kind === "user" ? ("user" as const) : ("unit" as const);

/** Only ids enter an approval, never a mutable display name or a dependency on selection order. */
export function audienceAtom(a: McpServerAudience) {
  return "audience:" + a.kind + ":" + targets(a).join(",");
}
export function audienceInput(view: McpAudienceView): McpServerAudience {
  switch (view.kind) {
    case "everyone":
      return { kind: "everyone" };
    case "user":
      return { kind: "user", userId: view.userId };
    case "units":
      return { kind: "units", unitIds: view.units.map((u) => u.id) };
  }
}

export async function serverAudiences(tx: Tx, id?: string) {
  const rows = await tx
    .select({
      serverId: mcpServerAudiences.serverId,
      kind: mcpServerAudiences.kind,
      targetId: mcpServerAudiences.targetId,
      userName: orgMembers.displayName,
      unitName: orgUnits.name,
    })
    .from(mcpServerAudiences)
    .leftJoin(
      orgMembers,
      and(eq(orgMembers.userId, mcpServerAudiences.targetId), eq(mcpServerAudiences.kind, "user")),
    )
    .leftJoin(
      orgUnits,
      and(eq(orgUnits.id, mcpServerAudiences.targetId), eq(mcpServerAudiences.kind, "unit")),
    )
    .where(id ? eq(mcpServerAudiences.serverId, id) : undefined)
    .orderBy(asc(mcpServerAudiences.targetId));
  const result = new Map<string, McpAudienceView>();
  for (const r of rows) {
    if (r.kind === "user")
      result.set(r.serverId, { kind: "user", userId: r.targetId, name: r.userName ?? "Former member" });
    else {
      const current = result.get(r.serverId);
      const units = current?.kind === "units" ? current.units : [];
      units.push({ id: r.targetId, name: r.unitName ?? "Former team" });
      result.set(r.serverId, { kind: "units", units });
    }
  }
  return result;
}

export async function serverAudience(tx: Tx, id: string): Promise<McpAudienceView> {
  return (await serverAudiences(tx, id)).get(id) ?? { kind: "everyone" };
}

async function validateAudience(tx: Tx, audience: McpServerAudience) {
  if (audience.kind === "everyone") return;
  const found =
    audience.kind === "user"
      ? await tx
          .select({ id: orgMembers.userId })
          .from(orgMembers)
          .where(and(eq(orgMembers.userId, audience.userId), isNull(orgMembers.deactivatedAt)))
      : await tx.select({ id: orgUnits.id }).from(orgUnits).where(inArray(orgUnits.id, audience.unitIds));
  if (found.length !== targets(audience).length)
    throw notFound("Choose active people or teams in this workspace", "audience_target_not_found");
}
export async function audienceImpact(tx: Tx, id: string, audience: McpServerAudience) {
  await validateAudience(tx, audience);
  if (audience.kind === "everyone") return { losing: 0 };
  const result = await tx.execute(
    sql`select app.mcp_audience_impact(${id}::uuid,${targetKind(audience)},${JSON.stringify(targets(audience))}::jsonb) as losing`,
  );
  return { losing: Number(result.rows[0]?.losing ?? 0) };
}

/** Caller holds the server lock (or created it in this transaction), after mcp.manage. Never touch credentials. */
export async function setServerAudience(core: Core, tx: Tx, id: string, input: McpServerAudience) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw new Error("an audience change needs an actor");
  const { losing } = await audienceImpact(tx, id, input);
  const previous = audienceInput(await serverAudience(tx, id));
  if (audienceAtom(previous) === audienceAtom(input)) return false;
  const ids = targets(input);
  await tx.delete(mcpServerAudiences).where(eq(mcpServerAudiences.serverId, id));
  if (ids.length)
    await tx.insert(mcpServerAudiences).values(
      ids.map((targetId) => ({
        organizationId,
        serverId: id,
        kind: targetKind(input),
        targetId,
        createdBy: userId,
      })),
    );
  await core.audit.record(tx, {
    action: "connector.audience_changed",
    resourceType: "mcp_server",
    resourceId: id,
    metadata: { serverId: id, targetIds: ids, targetCount: ids.length, losing },
  });
  return true;
}
