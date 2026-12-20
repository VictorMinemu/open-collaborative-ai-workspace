import {
  type MessagingProfiles,
  type MessagingScope,
  modelRefKey,
  MessagingScope as Scope,
} from "@ocw/contracts";
import { agents, orgMembers, orgUnits, messagingProfiles as profiles, type Tx } from "@ocw/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import { allowedModels } from "../agent";
import {
  botFacts,
  effectiveDailyLimit,
  findBot,
  loadBotFacts,
  loadPolicy,
  organizationHrAgentMatcher,
  readCapabilities,
} from "../bot-capabilities";
import { boundExternalQuote, loadAiChatPolicy, quoteExternalGeneration } from "../model-gateway";
import { agentResource, orgResource } from "../organization";
import { type Deps, mayManageLink } from "./access";
import type { Link } from "./leases";

export type Profile = typeof profiles.$inferSelect;
export async function eligibleModels(tx: Tx, d: Deps, now = new Date()) {
  const allowed = await allowedModels(d.core, tx);
  const { orgKeysEnabled } = await loadAiChatPolicy(tx);
  return d.core.env.OCW_MESSAGING_TARIFFS.filter(
    (t) =>
      (t.model.backend === "mock" || orgKeysEnabled) &&
      allowed.some((a) => a.provider === t.model.provider && a.modelId === t.model.modelId) &&
      quoteExternalGeneration(d.core.env, t.model, now)?.tariff.revision === t.revision,
  ).map((t) => t.model);
}
type Candidate = Pick<typeof agents.$inferSelect, "id" | "scope" | "status" | "ownerUserId">;

// Scope this decision to one request. Publishing a purpose and using it later
// each run it again against current membership, rules, unit ancestry and HR role.
async function authorizer(tx: Tx, d: Deps, operator: string, rows: readonly Candidate[]) {
  const ids = new Set([operator]);
  for (const row of rows) if (row.scope === "personal" && row.ownerUserId) ids.add(row.ownerUserId);
  const resolver = await d.perms.usersDecider(tx, [...ids]);
  const manage = resolver.allowed([operator], "bot.manage", orgResource).length > 0;
  const isHr = await organizationHrAgentMatcher(tx);
  return <T extends Candidate>(bot: T, facts: ReturnType<typeof botFacts>) => {
    if (bot.status !== "ready" || isHr(bot.id)) return null;
    const ownerId = bot.scope === "personal" ? bot.ownerUserId : null;
    if (bot.scope === "personal" && (!ownerId || !manage)) return null;
    const allowed = resolver.allowed([ownerId ?? operator], "bot.configure", (id) =>
      agentResource(facts, id),
    );
    return allowed.length ? { bot, ownerId } : null;
  };
}

export async function profileBot(tx: Tx, d: Deps, agentId: string, operator: string) {
  const bot = await findBot(tx, agentId);
  if (!bot) return null;
  const choose = await authorizer(tx, d, operator, [bot]);
  return choose(bot, await loadBotFacts(tx, bot));
}

export async function profileChoices(tx: Tx, d: Deps, operator: string): Promise<MessagingProfiles["bots"]> {
  const rows = await tx
    .select({
      id: agents.id,
      name: agents.name,
      ownerName: orgMembers.displayName,
      ownerUserId: agents.ownerUserId,
      scope: agents.scope,
      status: agents.status,
      unitPath: orgUnits.path,
    })
    .from(agents)
    .leftJoin(
      orgMembers,
      and(eq(agents.ownerUserId, orgMembers.userId), eq(agents.organizationId, orgMembers.organizationId)),
    )
    .leftJoin(
      orgUnits,
      and(eq(agents.unitId, orgUnits.id), eq(agents.organizationId, orgUnits.organizationId)),
    )
    .where(and(isNull(agents.deletedAt), eq(agents.status, "ready")))
    .orderBy(asc(agents.id));
  const choose = await authorizer(tx, d, operator, rows);
  const bots: MessagingProfiles["bots"] = [];
  for (const row of rows) {
    const target = choose(row, botFacts(row, row.unitPath ?? []));
    if (target)
      bots.push({
        id: row.id,
        name: (target.ownerId ? `${row.ownerName ?? "Member"} · personal agent` : row.name).slice(0, 80),
        personal: !!target.ownerId,
      });
  }
  return bots;
}
export function activeProfiles(tx: Tx, linkId: string) {
  return tx
    .select()
    .from(profiles)
    .where(and(eq(profiles.linkId, linkId), isNull(profiles.supersededAt)))
    .orderBy(profiles.revision);
}
export async function resolvePublicProfile(tx: Tx, d: Deps, l: Link, id: string | null, now = new Date()) {
  if (!id) return null;
  const [profile] = await tx
    .select()
    .from(profiles)
    .where(and(eq(profiles.linkId, l.id), eq(profiles.id, id), isNull(profiles.supersededAt)));
  if (profile?.consent !== "approved" || !(await mayManageLink(tx, d.perms, l.id, profile.createdBy)))
    return null;
  const target = await profileBot(tx, d, profile.agentId, profile.createdBy);
  if (!target || target.ownerId !== profile.ownerId) return null;
  const parsed = Scope.safeParse(profile.scope);
  if (!parsed.success) return null;
  const scope: MessagingScope = parsed.data;
  const quote = await boundExternalQuote(tx, d.core.env, scope.model, now);
  if (!quote || !(await eligibleModels(tx, d, now)).some((m) => modelRefKey(m) === modelRefKey(scope.model)))
    return null;
  const { bot } = target;
  const botLimit = effectiveDailyLimit(bot.scope, readCapabilities(bot), await loadPolicy(tx));
  return { id: profile.id, revision: profile.revision, agentId: profile.agentId, scope, quote, botLimit };
}
