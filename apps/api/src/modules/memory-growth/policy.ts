import { createHash } from "node:crypto";
import {
  BUILTIN_TOOLS,
  GROWTH_LIMITS,
  GROWTH_POOL_MODEL,
  GrowthModel,
  type GrowthReason,
  type GrowthSettingsUpdate,
  modelRefKey,
} from "@ocw/contracts";
import { auditEvents, memoryGrowthSettings, type Tx, tenantOf } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { agentFacts, findAgent } from "../agent";
import { currentTurnTools } from "../bot-capabilities";
import { decideMemory } from "../memory";
import { agentResource, orgResource, type PermissionService } from "../organization";
import type { GrowthDeps } from "./index";

export type GrowthPreference = typeof memoryGrowthSettings.$inferSelect;
export const preferenceKey = (agentId: string, ownerUserId: string) =>
  and(eq(memoryGrowthSettings.agentId, agentId), eq(memoryGrowthSettings.ownerUserId, ownerUserId));

/** A personal agent or a job id by itself never confers access to another person's settings. */
export async function ownedGrowthAgent(
  tx: Tx,
  perms: PermissionService,
  ownerUserId: string,
  agentId: string,
) {
  if (
    tenantOf(tx).userId !== ownerUserId &&
    !(await tx.execute(sql`select 1 where current_setting('app.user_id',true)=${ownerUserId}`)).rows.length
  )
    return null;
  const bot = await findAgent(tx, agentId);
  if (
    bot?.scope !== "personal" ||
    bot.ownerUserId !== ownerUserId ||
    bot.deletedAt ||
    bot.status === "disabled"
  )
    return null;
  const allowed = await perms.decide(
    tx,
    { kind: "user", userId: ownerUserId },
    "bot.read",
    agentResource(agentFacts(bot, []), ownerUserId),
  );
  return allowed.allowed ? bot : null;
}

export async function growthPolicy(tx: Tx, deps: GrowthDeps, ownerUserId: string, agentId: string) {
  const { core, modelGateway, perms, memory } = deps;
  const bot = await ownedGrowthAgent(tx, perms, ownerUserId, agentId);
  if (!bot) return null;
  const { organizationId } = tenantOf(tx);
  const payer = await core.identity.organizationName(organizationId);
  if (!payer) return null;
  const catalog = await modelGateway.reviewCatalog(tx);
  const { versions, policy } = catalog;
  // ADR-0115: the organization's ChatGPT subscription pool is one more explicit choice while it has an account for it.
  const models: GrowthModel[] = [
    ...catalog.models,
    ...((await modelGateway.poolUtilityAvailable(tx)) ? [GROWTH_POOL_MODEL] : []),
  ];
  const dailyLimit = Math.min(GROWTH_LIMITS.daily, policy.orgKeyDailyGenerations ?? GROWTH_LIMITS.daily);
  const costLimitMicros = policy.orgKeyDailyCostMicros;
  const policyId = createHash("sha256")
    .update(
      JSON.stringify([
        organizationId,
        payer,
        ownerUserId,
        agentId,
        models.map(modelRefKey),
        versions,
        policy.orgKeysEnabled,
        policy.orgKeyDailyGenerations,
        costLimitMicros,
        dailyLimit,
      ]),
    )
    .digest("hex");
  const actor = { kind: "agent" as const, agentId, onBehalfOfUserId: ownerUserId };
  const { tools } = await currentTurnTools(
    tx,
    perms,
    { agentId, humanUserId: ownerUserId, conversationKind: "dm" },
    core.env,
  );
  const scope = await memory.resolveToolScope(tx, { ...actor, scope: "personal" });
  const can = async (
    grain: "ai_chat.use" | "skill.use" | "skill.create" | "automation.create" | "work_session.create",
  ) => (await perms.decide(tx, { kind: "user", userId: ownerUserId }, grain, orgResource())).allowed;
  const available =
    bot.status === "ready" &&
    tools.includes(BUILTIN_TOOLS.memoryRead) &&
    scope !== null &&
    (await decideMemory(perms, tx, actor, "memory.read", scope.facts, undefined)).allowed &&
    (await can("ai_chat.use"));
  const writable =
    available &&
    tools.includes(BUILTIN_TOOLS.memoryWrite) &&
    (await decideMemory(perms, tx, actor, "memory.write", scope.facts, undefined)).allowed;
  const teams: { scopeId: string; label: string }[] = [];
  if (available && tools.includes(BUILTIN_TOOLS.memoryPropose)) {
    for (const s of await memory.listScopes(tx, ownerUserId)) {
      if (s.kind !== "unit" || s.unitKind !== "team") continue;
      if (
        (
          await memory.decideAgentRead(tx, {
            agentId,
            onBehalfOfUserId: ownerUserId,
            scopeId: s.id,
            audience: { userIds: [ownerUserId], unbounded: false },
          })
        ).allowed
      )
        teams.push({ scopeId: s.id, label: s.label });
    }
  }
  return {
    bot,
    payer,
    models,
    policy,
    policyId,
    dailyLimit,
    costLimitMicros,
    teams,
    available,
    writable,
    can,
    scope,
  };
}
export type GrowthPolicy = NonNullable<Awaited<ReturnType<typeof growthPolicy>>>;

/** Re-read the exact consent receipt and the live policy. Missing receipts fail closed. */
export async function growthReason(
  tx: Tx,
  policy: GrowthPolicy,
  settings: GrowthSettingsUpdate | GrowthPreference,
): Promise<GrowthReason | null> {
  if (
    !policy.available ||
    ((settings.memory || settings.style) && !policy.writable) ||
    (settings.sharedScopeId !== null && !policy.teams.some((t) => t.scopeId === settings.sharedScopeId)) ||
    (settings.skills && !(await policy.can("skill.use"))) ||
    (settings.completions && !(await policy.can("work_session.create"))) ||
    (settings.patterns && !(await policy.can("skill.create")) && !(await policy.can("automation.create")))
  )
    return "access_lost";
  if (!settings.enabled) return null;
  const parsed = GrowthModel.safeParse(settings.model);
  if (!parsed.success || !policy.models.some((m) => modelRefKey(m) === modelRefKey(parsed.data)))
    return "model_unavailable";
  if (parsed.data.backend === "org_key" && !settings.allowMetered) return "consent_changed";
  if ("expectedVersion" in settings) {
    // A paid choice (an organization key, the subscription pool) always names the policy the person saw.
    if (
      (settings.policyId !== undefined || parsed.data.backend !== "mock") &&
      settings.policyId !== policy.policyId
    )
      return "policy_changed";
  } else {
    const [receipt] = await tx
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.agentId, settings.agentId),
          eq(auditEvents.userId, settings.ownerUserId),
          eq(auditEvents.actorKind, "user"),
          eq(auditEvents.actorId, settings.ownerUserId),
          eq(auditEvents.action, "memory_growth.enrolled"),
          eq(auditEvents.result, "success"),
          sql`${auditEvents.metadata}->>'revision'=${String(settings.revision)} and ${auditEvents.metadata}->>'policyId'=${policy.policyId}`,
        ),
      )
      .limit(1);
    if (!receipt) return "policy_changed";
  }
  return null;
}
