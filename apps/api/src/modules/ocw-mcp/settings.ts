import {
  type McpPolicyUpdate as Change,
  McpPolicyUpdate,
  McpSettings,
  McpTargets,
  mcpPolicyAction,
  type OcwMcpTarget,
} from "@ocw/contracts";
import {
  agents,
  attachments,
  botTasks,
  conversations,
  mcpClientPolicies,
  memoryScopes,
  savedFiles,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { eq, sql } from "drizzle-orm";
import type { FastifyRequest } from "fastify";
import { type App, type Core, tenant } from "../../core";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { privatePerson, withPrivateSession } from "../identity";
import type { PermissionService } from "../organization";
import { currentInstallation, type InstalledMcp } from "./oauth-policy";

const stale = () => conflict("Review the current client settings.", "mcp_settings_changed");
export function policyTargets(ids: readonly string[], kinds: readonly string[]) {
  if (ids.length !== kinds.length) throw stale();
  return McpTargets.parse(ids.map((id, i) => ({ kind: kinds[i], id })));
}
async function manager(req: FastifyRequest, tx: Tx, perms: PermissionService) {
  await perms.assertCan(req, tx, "mcp.manage");
  if (!(await perms.myPermissions(req, tx)).externalMcpAdmin) throw forbidden();
}
async function currentSettings(tx: Tx, installed: InstalledMcp | null): Promise<McpSettings> {
  if (!installed) return { status: "off" };
  if (!(await currentInstallation(tx, installed))) throw stale();
  const { organizationId } = tenantOf(tx);
  const policies = await tx.select().from(mcpClientPolicies);
  const { policy, generation } = installed;
  return McpSettings.parse({
    status: "configured",
    organizationId,
    issuer: policy.issuer,
    resource: policy.resource,
    generation,
    clients: policy.profile.clients.map(({ id, name }) => {
      const row = policies.find((p) => p.clientId === id);
      const enabled = row?.enabled === true && row.generation === generation;
      return {
        id,
        name,
        enabled,
        revision: row?.revision ?? 0,
        scopes: enabled ? row.scopes : [],
        resources: enabled ? policyTargets(row.resourceIds, row.resourceKinds) : [],
      };
    }),
  });
}
// Check the kind as well as the ID under the administrator's ordinary tenant
// lens. The list is only a ceiling. Each operation still needs member access.
async function requireTarget(tx: Tx, r: OcwMcpTarget) {
  const table = {
    conversation: conversations,
    agent: agents,
    task: botTasks,
    scope: memoryScopes,
    attachment: attachments,
    saved: savedFiles,
  }[r.kind];
  const [target] = await tx.select({ id: table.id }).from(table).where(eq(table.id, r.id)).limit(1);
  if (!target) throw notFound();
}
async function changePolicy(
  core: Core,
  tx: Tx,
  installed: InstalledMcp | null,
  change: Change,
  confirm: (expected: Awaited<ReturnType<typeof mcpPolicyAction>>) => Promise<void>,
) {
  if (!installed || installed.generation !== change.generation || !(await currentInstallation(tx, installed)))
    throw stale();
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw forbidden();
  if (!installed.policy.profile.clients.some((c) => c.id === change.clientId)) throw notFound();
  // A lock also covers the first insert, when no client row exists yet.
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`${organizationId}:${change.clientId}`},735))`,
  );
  const [row] = await tx
    .select()
    .from(mcpClientPolicies)
    .where(eq(mcpClientPolicies.clientId, change.clientId))
    .for("update");
  if ((row?.revision ?? 0) !== change.expectedRevision || (!row && !change.enabled)) throw stale();
  for (const target of change.resources) await requireTarget(tx, target);
  await confirm(await mcpPolicyAction(organizationId, change));
  const values = {
    organizationId,
    userId,
    clientId: change.clientId,
    generation: installed.generation,
    revision: change.expectedRevision + 1,
    enabled: change.enabled,
    scopes: change.scopes,
    resourceIds: change.resources.map((r) => r.id),
    resourceKinds: change.resources.map((r) => r.kind),
    cutoff: row ? sql`greatest(${mcpClientPolicies.cutoff},clock_timestamp())` : sql`clock_timestamp()`,
  };
  const [saved] = row
    ? await tx
        .update(mcpClientPolicies)
        .set(values)
        .where(eq(mcpClientPolicies.id, row.id))
        .returning({ id: mcpClientPolicies.id })
    : await tx.insert(mcpClientPolicies).values(values).returning({ id: mcpClientPolicies.id });
  if (!saved) throw stale();
  await core.audit.record(tx, {
    action: change.enabled ? "external_mcp.enabled" : "external_mcp.disabled",
    resourceType: "mcp_client_policy",
    resourceId: saved.id,
    result: "success",
  });
  return currentSettings(tx, installed);
}

export function registerMcpSettings(
  app: App,
  core: Core,
  perms: PermissionService,
  installation: () => InstalledMcp | null,
) {
  const path = "/settings/external-mcp";
  const user = { config: { authz: "user" as const }, preHandler: [core.identity.requireUser] };
  app.get(path, { ...user, schema: { response: { 200: McpSettings } } }, async (req) => {
    await privatePerson(core, req);
    return core.db.withTenant(tenant(req), async (tx) => {
      await manager(req, tx, perms);
      return currentSettings(tx, installation());
    });
  });
  app.put(path, { ...user, schema: { body: McpPolicyUpdate, response: { 200: McpSettings } } }, async (req) =>
    withPrivateSession(core, req, (confirm) =>
      core.db.withTenant(tenant(req), async (tx) => {
        await manager(req, tx, perms);
        return changePolicy(core, tx, installation(), req.body, confirm);
      }),
    ),
  );
}
