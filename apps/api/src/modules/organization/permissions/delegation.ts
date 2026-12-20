import {
  canonicalJson,
  type DelegationMandate,
  type DelegationSelection,
  type Permission,
} from "@ocw/contracts";
import { agents, delegatedMandates, orgUnits, type Tx, tenantOf, workProjectSettings } from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { sha256Hex } from "../../../lib/crypto";
import { lockDelegationEpoch } from "../delegation-epochs";
import { lockUnits } from "../units";
import { loadPrincipalFacts, loadRules } from "./facts";
import { agentResource, agentTemplateResource, orgResource, unitResource, userResource } from "./policy";
import { decide, type PrincipalFacts, type ResourceFacts, type RuleFact } from "./resolve";
import { delegationController } from "./service";

type Pair = { requesterId: string; agentId: string; selection: DelegationSelection };
type Rule = DelegationMandate["permissions"][number];
export interface DelegatedAuthority {
  eligible: boolean;
  canConfirm: boolean;
  allowed: boolean;
  unitId: string | null;
  digest: string | null;
  permissions: Rule[];
}
const unavailable = (): DelegatedAuthority => ({
  eligible: false,
  canConfirm: false,
  allowed: false,
  unitId: null,
  digest: null,
  permissions: [],
});
const TOOL = "ocw_delegate_bot";

/** Retain every deny. A broad allow or a grant in a different membership is
 * not a direct grant of either principal's named operation on this scope. */
function narrowRules(rules: RuleFact[], unitId: string | null) {
  return rules.filter(
    (r) =>
      r.effect === "deny" ||
      (r.permission !== "bot.*" &&
        (!r.permission.startsWith("bot.") ||
          r.permission === "bot.read" ||
          r.permission === "bot.tool.use" ||
          (r.scopeUnitId === unitId && (r.subjectKind === "agent" || r.subjectKind === "user")))),
  );
}
function right(
  principal: PrincipalFacts,
  resource: ResourceFacts,
  rules: RuleFact[],
  permission: Rule["permission"],
): Rule {
  const subjectKind = principal.kind === "agent" ? "agent" : "user";
  const answer = decide(principal, resource, rules, permission);
  const grant = rules.find(
    (row) =>
      row.effect === "allow" &&
      row.permission === permission &&
      row.subjectKind === subjectKind &&
      row.subjectId === principal.id &&
      row.scopeUnitId === (resource.unitPath.at(-1) ?? null) &&
      row.tool === null &&
      row.pathPrefix === null,
  );
  const state = answer.allowed
    ? "allowed"
    : answer.denial?.reason === "missing_permission"
      ? "missing"
      : grant &&
          (answer.denial?.reason === "not_unit_manager" || answer.denial?.reason === "not_bot_configurer")
        ? "unavailable"
        : "denied";
  return { subjectKind, permission, ruleId: grant?.id ?? null, state };
}

/** Never dispatch from a preview. No mandate or a pending request means allowed=false,
 * even for an administrator requesting their own existing authority. */
export async function resolveDelegatedAuthority(
  tx: Tx,
  pair: Pair & { mandateId?: string },
): Promise<DelegatedAuthority> {
  const { selection, requesterId, agentId, mandateId } = pair;
  if (!tenantOf(tx).userId) return unavailable();
  await lockUnits(tx);
  await lockDelegationEpoch(tx, [requesterId]);
  const targetId = selection.operation === "configure" ? selection.targetId : null;
  if (targetId === agentId) return unavailable();
  const bots = await tx
    .select({
      id: agents.id,
      scope: agents.scope,
      status: agents.status,
      ownerUserId: agents.ownerUserId,
      unitId: agents.unitId,
      provider: agents.modelProvider,
      model: agents.modelId,
    })
    .from(agents)
    .where(and(inArray(agents.id, targetId ? [agentId, targetId] : [agentId]), isNull(agents.deletedAt)))
    .orderBy(agents.id)
    .for("share");
  const actor = bots.find((b) => b.id === agentId);
  const target = bots.find((b) => b.id === targetId);
  if (
    actor?.status !== "ready" ||
    actor.scope !== "personal" ||
    actor.ownerUserId !== requesterId ||
    (targetId && (target?.scope !== "team" || target.status !== "ready"))
  )
    return unavailable();
  const unitId = selection.operation === "create" ? selection.unitId : (target?.unitId ?? null);
  const unit = unitId
    ? (
        await tx
          .select({ id: orgUnits.id, path: orgUnits.path, archived: workProjectSettings.archivedAt })
          .from(orgUnits)
          .leftJoin(workProjectSettings, eq(orgUnits.id, workProjectSettings.unitId))
          .where(eq(orgUnits.id, unitId))
      )[0]
    : null;
  if (unitId && (!unit || unit.archived)) return unavailable();
  const requester = await loadPrincipalFacts(tx, { kind: "user", userId: requesterId });
  const agent = await loadPrincipalFacts(tx, { kind: "agent", agentId });
  const all = (await loadRules(tx)).sort((a, b) => a.id.localeCompare(b.id));
  const rules = narrowRules(all, unitId);
  const resource = (who: string | null) =>
    target
      ? agentResource(
          {
            scope: target.scope,
            ownerUserId: target.ownerUserId,
            disabled: false,
            unitPath: unit?.path ?? [],
          },
          who,
        )
      : unit
        ? unitResource(unit)
        : orgResource();
  const human = { ...resource(requesterId), tool: TOOL },
    acting = { ...resource(null), tool: TOOL };
  const ownerSource = agentResource(
    { scope: actor.scope, ownerUserId: requesterId, disabled: false },
    requesterId,
  );
  const check = (p: Permission, r: ResourceFacts) => decide(requester, r, all, p).allowed;
  if (
    agent.deactivated ||
    requester.deactivated ||
    !check("account.manage", userResource(requesterId, requesterId)) ||
    !check("bot.read", ownerSource) ||
    !check("bot.read", human) ||
    (unit && !check("unit.read", agentTemplateResource(unit)))
  )
    return unavailable();
  const direct = selection.operation === "create" ? "bot.delegate_create" : "bot.delegate_configure";
  const domain = target ? "bot.configure" : unit ? "bot.manage_unit" : "bot.manage";
  const permissions: Rule[] = [];
  for (const p of ["bot.delegate_propose", direct, domain] as const) {
    permissions.push(right(requester, human, rules, p));
    if (p !== "bot.manage") permissions.push(right(agent, acting, rules, p));
  }
  const asOwner = (permission: Permission) =>
    decide(agent, acting, rules, permission, { principal: requester, resource: human }).allowed;
  const canConfirm =
    permissions.every((p) => p.state === "allowed") &&
    asOwner("bot.delegate_propose") &&
    asOwner(direct) &&
    asOwner("bot.tool.use") &&
    (domain === "bot.manage" ? requester.orgRole === "admin" : asOwner(domain));
  const digest = sha256Hex(
    canonicalJson([
      "delegation.authority",
      1,
      tenantOf(tx).organizationId,
      requesterId,
      requester.orgRole,
      requester.memberUnitPaths,
      [...requester.leadOfUnitIds].sort(),
      agentId,
      actor.provider,
      actor.model,
      selection,
      unit?.path ?? [],
      target?.ownerUserId ?? null,
      permissions,
      canConfirm,
    ]),
  );
  const result = { eligible: true, canConfirm, allowed: false, unitId, digest, permissions };
  if (!mandateId || !canConfirm) return result;
  const [active] = await tx
    .select()
    .from(delegatedMandates)
    .where(
      and(
        eq(delegatedMandates.id, mandateId),
        eq(delegatedMandates.status, "active"),
        eq(delegatedMandates.requesterId, requesterId),
        eq(delegatedMandates.agentId, agentId),
        eq(delegatedMandates.operation, selection.operation),
        eq(delegatedMandates.authorityDigest, digest),
        sql`${delegatedMandates.expiresAt}>clock_timestamp()`,
      ),
    )
    .for("update");
  if (
    !active?.confirmedBy ||
    active.unitId !== unitId ||
    active.targetId !== targetId ||
    !(await delegationController(tx, active.confirmedBy))
  )
    return result;
  return { ...result, allowed: true };
}
