import {
  Id,
  McpAccess,
  type McpConsent,
  McpScopes,
  mcpConsentAction,
  type OcwMcpTarget,
} from "@ocw/contracts";
import { agents, mcpSubjectLinks, mcpUserConsents, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { AuthContext, Core } from "../../core";
import { conflict, notFound } from "../../lib/errors";
import { taskForMember } from "../agent-channel";
import { BOT_TURN_KINDS, readableConversation } from "../chat";
import { mcpFileDescription } from "../files";
import type { MemoryService } from "../memory";
import { agentResource, orgResource, type PermissionService } from "../organization";
import { consumePending, pendingLink } from "./link-state";
import { currentInstallation, type InstalledMcp } from "./oauth-policy";
import { policyTargets } from "./settings";
export type LinkDeps = { core: Core; perms: PermissionService; memory: MemoryService };
export const changed = () => conflict("Review the current client access.", "mcp_access_changed");

const Ceiling = z.object({
  id: Id,
  user_id: Id,
  client_id: z.string(),
  revision: z.int().positive(),
  cutoff: z.coerce.date(),
  scopes: McpScopes,
  resource_ids: z.array(Id),
  resource_kinds: z.array(z.string()),
});
export async function memberPolicies(
  tx: Tx,
  perms: PermissionService,
  installed: InstalledMcp,
  clientId?: string,
) {
  if (!(await currentInstallation(tx, installed))) throw changed();
  const result = await tx.execute(
    sql`select * from app.mcp_member_policies(${installed.generation},${clientId ?? null})`,
  );
  const active = [];
  for (const item of result.rows) {
    const row = Ceiling.parse(item);
    const registration = installed.policy.profile.clients.find((c) => c.id === row.client_id);
    if (
      !registration ||
      !(await perms.decide(tx, { kind: "user", userId: row.user_id }, "mcp.manage", orgResource())).allowed
    )
      continue;
    active.push({
      id: row.id,
      clientId: row.client_id,
      name: registration.name,
      revision: row.revision,
      cutoff: row.cutoff,
      scopes: row.scopes,
      resources: policyTargets(row.resource_ids, row.resource_kinds),
    });
  }
  return active;
}
export type MemberPolicy = Awaited<ReturnType<typeof memberPolicies>>[number];

export function selected(targets: readonly OcwMcpTarget[], target: OcwMcpTarget) {
  return targets.some((r) => r.kind === target.kind && r.id === target.id);
}
/** Show only permitted IDs. The name, contents and access rules of a
 * resource are never projected from an administrator's view. */
export async function visibleTargets(
  tx: Tx,
  { core, perms, memory }: LinkDeps,
  targets: readonly OcwMcpTarget[],
) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId) return [];
  const available: OcwMcpTarget[] = [];
  for (const item of targets) {
    const id = item.id;
    if (item.kind === "conversation") {
      if (await readableConversation(tx, userId, id, BOT_TURN_KINDS)) available.push(item);
    } else if (item.kind === "scope") {
      if (await memory.memoryForMember(tx, [userId], id)) available.push(item);
    } else if (item.kind === "agent") {
      const [a] = await tx
        .select({ ownerUserId: agents.ownerUserId, scope: agents.scope, status: agents.status })
        .from(agents)
        .where(eq(agents.id, id));
      if (
        a &&
        a.status !== "disabled" &&
        (
          await perms.decide(
            tx,
            { kind: "user", userId },
            "bot.read",
            agentResource({ ownerUserId: a.ownerUserId, scope: a.scope, disabled: false }, userId),
          )
        ).allowed
      )
        available.push(item);
    } else if (item.kind === "task") {
      const tasks = await taskForMember(
        tx,
        core,
        perms,
        [userId],
        userId,
        { op: "inspect", taskId: id },
        0,
        1,
        (conversationId) => selected(targets, { kind: "conversation", id: conversationId }),
        [id],
        async () => false,
      );
      if (tasks?.items.length) available.push(item);
    } else {
      const file = await mcpFileDescription(
        core,
        organizationId,
        [userId],
        item.kind === "saved" ? { root: "saved", savedFileId: id } : { root: "attachment", attachmentId: id },
      );
      if (
        file &&
        (item.kind === "saved" ||
          (file.source.parentId && selected(targets, { kind: "conversation", id: file.source.parentId })))
      )
        available.push(item);
    }
  }
  return available;
}

export async function listMcpAccess(
  tx: Tx,
  deps: LinkDeps,
  auth: AuthContext,
  installed: InstalledMcp | null,
): Promise<McpAccess> {
  if (!installed) return { status: "off" };
  const { policy, generation } = installed;
  const clients = [];
  const policies = await memberPolicies(tx, deps.perms, installed);
  for (const p of policies)
    clients.push({
      id: p.clientId,
      name: p.name,
      revision: p.revision,
      enabled: true,
      scopes: p.scopes,
      resources: await visibleTargets(tx, deps, p.resources),
    });
  const pending = await pendingLink(deps.core, auth);
  const state = pending?.state;
  const valid =
    state?.generation === generation &&
    policies.some(
      (p) => p.clientId === state.clientId && p.id === state.policyId && p.revision === state.revision,
    );
  const rows = await tx
    .select({ l: mcpSubjectLinks, c: mcpUserConsents })
    .from(mcpSubjectLinks)
    .innerJoin(
      mcpUserConsents,
      and(
        eq(mcpUserConsents.organizationId, mcpSubjectLinks.organizationId),
        eq(mcpUserConsents.linkId, mcpSubjectLinks.id),
        eq(mcpUserConsents.userId, mcpSubjectLinks.userId),
      ),
    )
    .where(
      and(
        eq(mcpSubjectLinks.userId, auth.userId),
        isNull(mcpSubjectLinks.revokedAt),
        isNull(mcpUserConsents.revokedAt),
        sql`${mcpUserConsents.expiresAt}>clock_timestamp()`,
      ),
    );
  const grants = [];
  for (const { l, c } of rows) {
    if (l.generation !== generation || l.resource !== policy.resource || l.issuer !== policy.issuer) continue;
    const client = clients.find((p) => p.id === l.clientId && p.revision === l.policyRevision);
    const scopes = client?.scopes.filter((s) => c.scopes.includes(s)) ?? [];
    const resources = policyTargets(c.resourceIds, c.resourceKinds).filter(
      (r) => client && selected(client.resources, r),
    );
    grants.push({
      id: l.id,
      clientId: l.clientId,
      scopes,
      resources,
      issuedAt: new Date(c.cutoff).toISOString(),
      expiresAt: new Date(c.expiresAt).toISOString(),
    });
  }
  return McpAccess.parse({
    status: "configured",
    issuer: policy.issuer,
    resource: policy.resource,
    generation,
    organizationId: auth.organizationId,
    clients,
    pending: state
      ? {
          id: state.id,
          generation: state.generation,
          clientId: state.clientId,
          revision: state.revision,
          expiresAt: new Date(state.expires).toISOString(),
          status:
            !valid || state.phase === "failed"
              ? "failed"
              : state.phase === "verified"
                ? "verified"
                : "awaiting",
        }
      : null,
    grants,
  });
}
export async function consentToMcp(
  tx: Tx,
  deps: LinkDeps,
  auth: AuthContext,
  installed: InstalledMcp,
  body: McpConsent,
  confirm: (expected: Awaited<ReturnType<typeof mcpConsentAction>>) => Promise<void>,
) {
  const { core } = deps;
  const { generation, policy } = installed;
  const [client] = await memberPolicies(tx, deps.perms, installed, body.clientId);
  if (
    !client ||
    client.revision !== body.expectedRevision ||
    generation !== body.generation ||
    body.scopes.some((scope) => !client.scopes.includes(scope)) ||
    body.resources.some((r) => !selected(client.resources, r))
  )
    throw changed();
  const current = await pendingLink(core, auth);
  const state = current?.state;
  if (
    !current ||
    state?.phase !== "verified" ||
    state.id !== body.pendingId ||
    state.policyId !== client.id ||
    state.generation !== generation ||
    state.clientId !== body.clientId ||
    state.revision !== client.revision ||
    body.resources.length !== (await visibleTargets(tx, deps, body.resources)).length
  )
    throw changed();
  const expiresAt = new Date(body.expiresAt);
  if (expiresAt.getTime() <= Date.now() || expiresAt.getTime() > Date.now() + 30 * 86400000) throw changed();
  await confirm(await mcpConsentAction(body));
  await consumePending(core, auth, current);
  const { organizationId, userId } = auth;
  // A reused public client may belong to only one active member. The partial
  // unique index serializes even two organizations racing on the same tuple.
  const [link] = await tx
    .insert(mcpSubjectLinks)
    .values({
      organizationId,
      userId,
      policyId: client.id,
      policyRevision: client.revision,
      generation,
      issuer: policy.issuer,
      resource: policy.resource,
      clientId: client.clientId,
      subjectKey: state.subjectKey,
      cutoff: sql`clock_timestamp()`,
    })
    .onConflictDoNothing()
    .returning({ id: mcpSubjectLinks.id });
  if (!link || state.expires <= Date.now() || expiresAt.getTime() <= Date.now()) throw changed();
  await tx.insert(mcpUserConsents).values({
    organizationId,
    userId,
    linkId: link.id,
    scopes: body.scopes,
    resourceIds: body.resources.map((r) => r.id),
    resourceKinds: body.resources.map((r) => r.kind),
    cutoff: sql`clock_timestamp()`,
    expiresAt: expiresAt.toISOString(),
  });
  await core.audit.record(tx, {
    action: "external_mcp.consented",
    resourceType: "mcp_link",
    resourceId: link.id,
    result: "success",
  });
  return { ok: true as const };
}
export async function revokeMcpAccess(tx: Tx, core: Core, auth: AuthContext, id: string) {
  const [link] = await tx
    .update(mcpSubjectLinks)
    .set({ revokedAt: sql`clock_timestamp()`, cutoff: sql`clock_timestamp()` })
    .where(
      and(
        eq(mcpSubjectLinks.userId, auth.userId),
        eq(mcpSubjectLinks.id, id),
        isNull(mcpSubjectLinks.revokedAt),
      ),
    )
    .returning({ id: mcpSubjectLinks.id });
  if (!link) throw notFound();
  await tx
    .update(mcpUserConsents)
    .set({ revokedAt: sql`clock_timestamp()`, revision: sql`${mcpUserConsents.revision}+1` })
    .where(
      and(
        eq(mcpUserConsents.userId, auth.userId),
        eq(mcpUserConsents.linkId, id),
        isNull(mcpUserConsents.revokedAt),
      ),
    );
  await core.audit.record(tx, {
    action: "external_mcp.revoked",
    resourceType: "mcp_link",
    resourceId: id,
    result: "success",
  });
  return { ok: true as const };
}
