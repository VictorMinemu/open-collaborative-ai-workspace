import { Id } from "@ocw/contracts";
import {
  conversationMembers,
  conversations,
  devices,
  type Tx,
  tenantOf,
  workSessions,
  workspaceMcpAudience,
  workspaceMcpSources,
} from "@ocw/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";

import { type McpPrincipal, type McpSource, retainsMcpSources as retains } from "../ocw-mcp";
import { type PermissionService, uuidArray } from "../organization";
import { mcpReaders } from "./mcp-principal";
import type { SessionRow, WorkSessionService } from "./service";

const references = z
  .array(
    z.strictObject({
      sourceKind: z.enum(["conversation", "message", "task", "agent", "file", "scope", "memory"]),
      sourceId: Id,
      sourceVersion: z.string().min(1).max(128),
      parentId: Id.nullable(),
      sourceType: z.string().min(1).max(128).nullable(),
      tainted: z.boolean(),
    }),
  )
  .max(256);

export async function checkMcpAudience(tx: Tx, sessionId: string, userId: string, access: string[]) {
  if (!access.includes("mcp_bound")) return access;
  const res = await tx.execute(sql`select app.mcp_source_refs(${sessionId}::uuid,${userId}::uuid) as refs`);
  const parsed = references.safeParse(res.rows[0]?.refs);
  return parsed.success && (await retains(tx, userId, parsed.data)) ? access : ["mcp_blocked"];
}

/** Called only under the Work Zone session lock. No source content or projection is saved. */
export async function retainMcpSources(
  tx: Tx,
  { service, perms }: { service: Pick<WorkSessionService, "lock">; perms: PermissionService },
  principal: McpPrincipal,
  sources: readonly McpSource[],
) {
  const { organizationId, userId } = tenantOf(tx);
  const { source, readers } = principal;
  if (
    source.kind !== "device" ||
    principal.organizationId !== organizationId ||
    principal.userId !== userId ||
    !userId ||
    !readers.includes(userId) ||
    readers.length > 200 ||
    !references.safeParse(sources).success
  )
    return false;
  const s = await service.lock(tx, source.workSessionId);
  if (!s || s.deviceId !== source.deviceId || s.mcpGeneration !== source.generation || s.status !== "running")
    return false;
  // Synchronize the first binding with a concurrent member removal. After binding the
  // database narrows the ceiling atomically with the removal, even across restarts.
  const ids = [
    ...new Set(
      sources.flatMap((r) =>
        r.sourceKind === "conversation"
          ? [r.sourceId]
          : r.parentId && ["message", "task", "agent", "file"].includes(r.sourceKind)
            ? [r.parentId]
            : [],
      ),
    ),
  ].sort();
  if (ids.length) {
    await tx
      .select({ id: conversations.id })
      .from(conversations)
      .where(inArray(conversations.id, ids))
      .orderBy(conversations.id)
      .for("share");
    await tx
      .select({ id: conversationMembers.memberId })
      .from(conversationMembers)
      .where(
        and(
          inArray(conversationMembers.conversationId, ids),
          eq(conversationMembers.memberKind, "user"),
          inArray(conversationMembers.memberId, [...readers]),
        ),
      )
      .orderBy(conversationMembers.conversationId, conversationMembers.memberId)
      .for("share");
  }
  const live = await mcpReaders(tx, perms, s);
  if (live.length !== readers.length || live.some((id, i) => id !== readers[i])) return false;
  for (const id of live) if (!(await retains(tx, id, sources, true))) return false;
  const previous = await tx
    .select()
    .from(workspaceMcpSources)
    .where(eq(workspaceMcpSources.workSessionId, s.id));
  const key = (r: McpSource) => [r.sourceKind, r.sourceId, r.sourceVersion].join(":");
  const prior = new Map(previous.map((r) => [key(r), r]));
  const additions = new Map<string, McpSource>();
  for (const r of sources) {
    const id = key(r),
      old = prior.get(id) ?? additions.get(id);
    if (!old) additions.set(id, r);
    else if (old.parentId !== r.parentId || old.sourceType !== r.sourceType || old.tainted !== r.tainted)
      return false;
  }
  if (previous.length + additions.size > 256) return false;
  if (!s.mcpBound)
    await tx
      .insert(workspaceMcpAudience)
      .values(live.map((userId) => ({ organizationId, workSessionId: s.id, userId })));
  else await narrowMcpAudience(tx, perms, s);
  if (additions.size)
    await tx
      .insert(workspaceMcpSources)
      .values(Array.from(additions.values(), (r) => ({ ...r, organizationId, workSessionId: s.id })));
  const tainted = s.mcpTainted || source.tainted || sources.some((r) => r.tainted);
  await tx
    .update(workSessions)
    .set({
      mcpBound: true,
      mcpTainted: tainted,
      ...(tainted && s.startedByAgentId && !s.taintedAt ? { taintedAt: sql`clock_timestamp()` } : {}),
    })
    .where(eq(workSessions.id, s.id));
  return true;
}

export async function narrowMcpAudience(tx: Tx, perms: PermissionService, s: SessionRow) {
  const ids = await mcpReaders(tx, perms, s);
  await tx.execute(sql`select app.mcp_narrow_readers(${s.id}::uuid,${uuidArray(ids)})`);
}

/** The author and the physical device owner must both retain all prior context. */
export async function retainedTurnAllowed(tx: Tx, perms: PermissionService, s: SessionRow, authorId: string) {
  const live = await mcpReaders(tx, perms, s);
  if (!live.includes(authorId)) return false;
  const [device] = await tx
    .select({ owner: devices.ownerUserId })
    .from(devices)
    .where(eq(devices.id, s.deviceId));
  return !!device && live.includes(device.owner);
}

export async function dependentMcpTopics(tx: Tx, kind: McpSource["sourceKind"], id: string) {
  const res = await tx.execute(sql`select app.mcp_dependents(${kind},${id}::uuid) as session_id`);
  return res.rows.map((r) => `ws:${r.session_id}`);
}
