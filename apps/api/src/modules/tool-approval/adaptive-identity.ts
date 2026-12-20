import {
  type AdaptiveCandidate,
  type AdaptiveEnrollment,
  AdaptiveOption,
  canonicalJson,
  isInventoryMode,
  ReviewIdentity,
  ReviewLabel,
  ReviewRevision,
} from "@ocw/contracts";
import {
  type adaptiveNominations,
  adaptiveReviewers,
  type adaptiveRules,
  agents,
  approvalPolicyRevisions,
  botToolGrants,
  mcpServerAudiences,
  mcpServers,
  mcpServerTools,
  orgMembers,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, asc, count, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { sha256Hex } from "../../lib/crypto";
import { conflict, forbidden, notFound } from "../../lib/errors";
import { mcpServerUsable } from "../mcp";
import {
  createPermissionService,
  delegationController,
  loadPrincipalFacts,
  lockDelegationEpoch,
  userResource,
} from "../organization";
import { inventoryBinding } from "./adaptive-descriptor";
import { lockPolicySnapshot } from "./binding";
import { personalGate, personalRulesFor } from "./personal";
import { approvalFactsFor, loadToolApprovalPolicies } from "./policies";
import { reviewerGroups } from "./policy-roster";
import { applicablePolicies } from "./resolve";

export type AdaptiveRuleRow = typeof adaptiveRules.$inferSelect;
type Selection = Pick<AdaptiveEnrollment, "requesterId" | "agentId" | "installationId">;
export const adaptiveChanged = () => conflict("Review this lookup again.", "adaptive_changed");
export const noLookup = () => notFound("Lookup unavailable.", "adaptive_unavailable");
export const digest = (input: unknown) => sha256Hex(canonicalJson(input));
export async function lockAdaptiveSources(tx: Tx, people: readonly string[]) {
  await lockPolicySnapshot(tx);
  await lockDelegationEpoch(tx, people);
}
export async function adaptiveAdmin(tx: Tx, id: string) {
  if (!(await delegationController(tx, id, "tool_approval.manage"))) throw forbidden();
}
export async function adaptiveRevision(tx: Tx) {
  const [totals] = await tx.select({ n: count() }).from(approvalPolicyRevisions);
  return ReviewRevision.parse((totals?.n ?? 0) + 1);
}
export async function reviewPerson(tx: Tx, id: string) {
  const [row] = await tx
    .select({ id: orgMembers.userId, name: orgMembers.displayName })
    .from(orgMembers)
    .where(and(eq(orgMembers.userId, id), isNull(orgMembers.deactivatedAt)));
  const v = ReviewIdentity.safeParse(row);
  if (!v.success) throw noLookup();
  return v.data;
}
export async function inventorySubject(core: Core, tx: Tx, s: Pick<Selection, "requesterId" | "agentId">) {
  const [bot] = await tx
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(
      and(
        eq(agents.id, s.agentId),
        eq(agents.scope, "personal"),
        eq(agents.ownerUserId, s.requesterId),
        eq(agents.status, "ready"),
        isNull(agents.deletedAt),
      ),
    )
    .for("share");
  if (!bot || !ReviewLabel.safeParse(bot.name).success) throw noLookup();
  const requester = await reviewPerson(tx, s.requesterId);
  const perms = createPermissionService(core);
  if (
    !(
      await perms.decide(
        tx,
        { kind: "user", userId: s.requesterId },
        "account.manage",
        userResource(s.requesterId, s.requesterId),
      )
    ).allowed
  )
    throw noLookup();
  // Resolve exactly the same private, owner-only delivery as an inventory call. No account or conversation is borrowed.
  const live = await core.inventoryTools?.(tx, s.agentId, s.requesterId);
  if (!live) throw noLookup();
  return { requester, agent: bot, live };
}
export async function inventoryChoices(
  core: Core,
  tx: Tx,
  s: Pick<Selection, "requesterId" | "agentId">,
  only?: string,
) {
  const { requester, agent, live } = await inventorySubject(core, tx, s);
  const installations = await tx
    .select({ server: mcpServers, tool: mcpServerTools, granted: botToolGrants.createdAt })
    .from(mcpServers)
    .innerJoin(mcpServerTools, eq(mcpServerTools.serverId, mcpServers.id))
    .innerJoin(
      botToolGrants,
      and(
        eq(botToolGrants.agentId, s.agentId),
        eq(botToolGrants.sourceKind, "mcp"),
        eq(botToolGrants.sourceId, mcpServers.id),
        eq(botToolGrants.toolName, mcpServerTools.openclawName),
      ),
    )
    .where(
      and(
        only ? eq(mcpServers.id, only) : undefined,
        eq(mcpServerTools.name, "read_record"),
        eq(mcpServers.personalAllowed, true),
        eq(mcpServers.orgEnabled, true),
        eq(mcpServers.status, "ready"),
        eq(mcpServers.accountChoice, "default"),
      ),
    )
    .orderBy(asc(mcpServers.id))
    .limit(100)
    .for("share");
  const options = [];
  for (const { server, tool, granted } of installations) {
    if (
      !server.url ||
      !isInventoryMode(server.authMode) ||
      !live.tools.includes(tool.openclawName) ||
      live.toolFlags[tool.openclawName]?.sideEffecting !== false ||
      !(await mcpServerUsable(tx, server.id, s.requesterId))
    )
      continue;
    const binding = inventoryBinding(core.env.OCW_INVENTORY_ENDPOINTS, server, tool);
    if (!binding) continue;
    const option = AdaptiveOption.safeParse({
      installationId: server.id,
      installation: server.name,
      operation: "read_record",
      destination: server.url,
    });
    if (!option.success) continue;
    options.push({ public: option.data, binding, requester, agent, server, tool, granted });
  }
  return options;
}
export async function adaptiveIdentity(core: Core, tx: Tx, s: Selection & { recordId: number }) {
  const [choice] = await inventoryChoices(core, tx, s, s.installationId);
  if (!choice) throw noLookup();
  const { tool, binding, granted, requester, agent } = choice;
  const subject = { agentId: s.agentId, userId: s.requesterId };
  const facts = await approvalFactsFor(tx, subject);
  const policies = applicablePolicies(
    await loadToolApprovalPolicies(tx, s.requesterId),
    facts,
    tool.openclawName,
  ).sort((a, b) => a.id.localeCompare(b.id));
  const personal = (await personalRulesFor(tx, subject, [tool.openclawName])).get(tool.openclawName);
  if (!personal?.owner || personal.destructive) throw noLookup();
  const mandatory = personalGate(personal) || policies.length > 0;
  const principal = await loadPrincipalFacts(tx, { kind: "user", userId: s.requesterId });
  const audience = await tx
    .select()
    .from(mcpServerAudiences)
    .where(eq(mcpServerAudiences.serverId, s.installationId))
    .orderBy(asc(mcpServerAudiences.kind), asc(mcpServerAudiences.targetId))
    .for("share");
  const operationDigest = digest([
    "inventory_availability",
    1,
    tool.name,
    tool.openclawName,
    canonicalJson({ id: s.recordId }),
    binding.schemaDigest,
  ]);
  const audienceDigest = digest([
    "personal",
    s.requesterId,
    s.agentId,
    audience.map((a) => [a.kind, a.targetId, new Date(a.createdAt).toISOString()]),
  ]);
  const authorityDigest = digest([
    tenantOf(tx).organizationId,
    requester,
    agent,
    choice.public,
    principal.orgRole,
    principal.memberUnitPaths.map((p) => [...p]).sort(),
    personal.preference,
    personal.version,
    new Date(granted).toISOString(),
    policies.map((p) => [p.id, p.version, p.mode, p.scopeUnitId, p.scopeUserId ?? null, p.quorum ?? null]),
  ]);
  const atoms = { ...binding, operationDigest, audienceDigest, authorityDigest, riskVersion: 1 };
  return { ...choice, atoms, mandatory };
}
export async function adaptivePool(tx: Tx, owner: string, reviewers: string[]) {
  if (
    !reviewers.length ||
    reviewers.length > 8 ||
    reviewers.includes(owner) ||
    new Set(reviewers).size !== reviewers.length
  )
    throw adaptiveChanged();
  const ids = [...reviewers].sort();
  const [pool] = await reviewerGroups(
    tx,
    [{ seats: 1, selectors: ids.map((userId) => ({ kind: "user", userId })) }],
    null,
    [owner],
  );
  if (!pool || digest(pool.eligibleIds) !== digest(ids)) throw adaptiveChanged();
  const people = [];
  for (const id of ids) people.push(await reviewPerson(tx, id));
  return people;
}
export async function adaptiveRoster(tx: Tx, row: AdaptiveRuleRow) {
  const voters = await tx
    .select({ id: adaptiveReviewers.reviewerId })
    .from(adaptiveReviewers)
    .where(eq(adaptiveReviewers.ruleId, row.id))
    .orderBy(asc(adaptiveReviewers.position));
  return adaptivePool(
    tx,
    row.requesterId,
    voters.map((v) => v.id),
  );
}
export async function currentAdaptiveRule(core: Core, tx: Tx, row: AdaptiveRuleRow) {
  if (row.endedAt || row.suspendedAt) throw adaptiveChanged();
  await adaptiveAdmin(tx, row.enrolledBy);
  const choice = await adaptiveIdentity(core, tx, row);
  const reviewers = await adaptiveRoster(tx, row);
  const keys = Object.keys(choice.atoms) as (keyof typeof choice.atoms)[];
  if (keys.some((k) => choice.atoms[k] !== row[k]) || row.reviewerDigest !== digest(reviewers))
    throw adaptiveChanged();
  return { ...choice, reviewers };
}

export async function projectCandidate(
  core: Core,
  tx: Tx,
  n: typeof adaptiveNominations.$inferSelect,
): Promise<AdaptiveCandidate> {
  const choice = await adaptiveIdentity(core, tx, n);
  if (choice.mandatory) throw adaptiveChanged();
  const facts = {
    ...choice.public,
    nominationId: n.id,
    revision: await adaptiveRevision(tx),
    requester: choice.requester,
    agent: choice.agent,
    arguments: { id: n.recordId },
    expiresAt: new Date(new Date(n.createdAt).getTime() + 86400000).toISOString(),
  };
  return { ...facts, commitment: digest(["inventory.review", 1, n.organizationId, facts, choice.atoms]) };
}
