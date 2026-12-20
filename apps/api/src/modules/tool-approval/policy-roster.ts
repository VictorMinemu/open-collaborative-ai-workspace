import {
  canonicalJson,
  matchesToolPattern,
  type QuorumAmountDescriptor,
  type QuorumGroup,
  type QuorumSeatGroup,
  type QuorumSelector,
  TOOL_CALL_KIND,
} from "@ocw/contracts";
import {
  approvalPolicyRevisions,
  approvalRequests,
  mcpServers,
  mcpServerTools,
  orgMembers,
  type Tx,
  tenantOf,
  toolApprovalPolicies,
  toolCallApprovals,
  unitMemberships,
} from "@ocw/db";
import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { badRequest } from "../../lib/errors";
import { invalidateUnclaimedReviews } from "../approval";
import {
  decidePermission,
  loadPrincipalFactsMany,
  loadRules,
  orgResource,
  type PrincipalFacts,
} from "../organization";
import { seatProgress } from "./obligations";
import { approvalFactsFor, type StoredPolicy } from "./policies";
import { paymentDescriptor } from "./quorum-policy";

const bad = () => badRequest("Choose active, distinct reviewers in this scope.", "quorum_unavailable");
const MAX = 100;
export async function amountDescriptors(tx: Tx) {
  const rows = await tx
    .select({ tool: mcpServerTools, server: mcpServers })
    .from(mcpServerTools)
    .innerJoin(mcpServers, eq(mcpServers.id, mcpServerTools.serverId))
    .where(
      and(
        eq(mcpServerTools.name, "submit_payment"),
        eq(mcpServers.status, "ready"),
        eq(mcpServers.orgEnabled, true),
      ),
    )
    .orderBy(mcpServers.id)
    .limit(MAX);
  const byTool = new Map<string, QuorumAmountDescriptor>();
  for (const { tool, server } of rows) {
    if (tool.openclawName !== `${server.safeName}__${tool.name}` || tool.readOnly) continue;
    const descriptor = paymentDescriptor({
      serverId: server.id,
      name: tool.name,
      schema: tool.inputSchema,
      revision: canonicalJson([
        server.safeName,
        server.updatedAt,
        server.transport,
        server.url,
        server.authMode,
        tool.destructive,
      ]),
    });
    if (descriptor) byTool.set(tool.openclawName, descriptor);
  }
  return byTool;
}
function accepts(s: QuorumSelector, f: PrincipalFacts) {
  switch (s.kind) {
    case "user":
      return f.id === s.userId;
    case "org_role":
      return f.orgRole === s.role;
    case "unit_lead":
      return f.leadOfUnitIds.has(s.unitId);
  }
}

/** Membership and explicit denies are always checked through the same resolver as ordinary reviewers. */
export async function reviewerGroups(
  tx: Tx,
  groups: readonly QuorumGroup[],
  scopeUnitId: string | null,
  exclude: readonly string[],
  saving = false,
  legacy = false,
): Promise<QuorumSeatGroup[]> {
  const selectors = groups.flatMap((g) => g.selectors);
  const users = selectors.flatMap((s) => (s.kind === "user" ? [s.userId] : []));
  const roles = selectors.flatMap((s) => (s.kind === "org_role" ? [s.role] : []));
  const units = selectors.flatMap((s) => (s.kind === "unit_lead" ? [s.unitId] : []));
  if (!legacy && units.some((id) => id !== scopeUnitId)) throw bad();
  const candidates = await tx
    .select({ id: orgMembers.userId })
    .from(orgMembers)
    .where(
      and(
        isNull(orgMembers.deactivatedAt),
        or(
          inArray(orgMembers.userId, users),
          inArray(orgMembers.role, roles),
          inArray(
            orgMembers.userId,
            tx
              .select({ id: unitMemberships.userId })
              .from(unitMemberships)
              .where(and(inArray(unitMemberships.unitId, units), eq(unitMemberships.role, "lead"))),
          ),
        ),
      ),
    )
    .orderBy(orgMembers.userId)
    .limit(MAX + exclude.length + 1);
  const rules = await loadRules(tx);
  const facts = await loadPrincipalFactsMany(
    tx,
    candidates.map((c) => c.id),
  );
  const people = [...facts.values()].filter(
    (f) =>
      !exclude.includes(f.id) &&
      !f.deactivated &&
      f.kind === "user" &&
      decidePermission(f, orgResource(), rules, "org.read").allowed,
  );
  if (people.length > MAX || candidates.length > MAX + exclude.length) throw bad();
  if (saving && selectors.some((s) => !people.some((f) => accepts(s, f)))) throw bad();
  const resolved = groups.map((group) => ({
    seats: group.seats,
    eligibleIds: people
      .filter((f) => group.selectors.some((s) => accepts(s, f)))
      .map((f) => f.id)
      .sort(),
  }));
  const count = seatProgress(
    resolved,
    people.map((f) => f.id),
  );
  if (count.completed !== count.required) throw bad();
  return resolved;
}

/** The same write transaction publishes one version, or none of it. Never infer a descriptor from its name alone. */
export async function saveQuorumRule(tx: Tx, row: StoredPolicy, previous?: StoredPolicy, deleted = false) {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw bad();
  const quorum = deleted ? undefined : row.quorum;
  if (!quorum && !previous?.quorum) return;
  let source: QuorumAmountDescriptor | undefined;
  if (quorum) {
    if (row.mode !== "always" || row.reusableScopes.length) throw bad();
    await reviewerGroups(tx, quorum.groups, row.scopeUnitId, [], true);
    if (quorum.amount) {
      source = (await amountDescriptors(tx)).get(row.toolPattern);
      if (!source || source.id !== quorum.amount.descriptorId)
        throw badRequest("This operation cannot use that amount rule.", "quorum_descriptor_unavailable");
      for (const tier of quorum.amount.tiers)
        await reviewerGroups(tx, tier.groups, row.scopeUnitId, [], true);
      await tx
        .update(toolApprovalPolicies)
        .set({ quorum: { ...quorum, source } })
        .where(and(eq(toolApprovalPolicies.id, row.id), eq(toolApprovalPolicies.version, row.version)));
    }
  }
  const revision = row.version + (deleted ? 1 : 0);
  const commitment = sha256Hex(
    canonicalJson([
      1,
      row.id,
      revision,
      row.scopeUnitId,
      row.toolPattern,
      row.mode,
      row.approverKind,
      row.approverUserIds,
      quorum ?? null,
      source ?? null,
      deleted,
    ]),
  );
  await tx.insert(approvalPolicyRevisions).values({
    organizationId,
    userId,
    policyId: row.id,
    scopeUnitId: row.scopeUnitId,
    revision,
    commitment,
    descriptorId: source?.id ?? null,
  });
  const calls = await tx
    .select({
      id: toolCallApprovals.id,
      tool: toolCallApprovals.tool,
      agentId: toolCallApprovals.agentId,
      userId: toolCallApprovals.requestedForUserId,
    })
    .from(toolCallApprovals)
    .innerJoin(approvalRequests, eq(approvalRequests.resourceId, toolCallApprovals.id))
    .where(
      and(
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        inArray(approvalRequests.status, ["pending", "approved"]),
        isNull(approvalRequests.consumedAt),
        sql`${approvalRequests.expiresAt}>clock_timestamp()`,
      ),
    );
  const changed: string[] = [];
  for (const call of calls) {
    if (!matchesToolPattern(row.toolPattern, call.tool)) continue;
    const unit = row.scopeUnitId;
    if (unit) {
      const facts = await approvalFactsFor(tx, call);
      if (!facts.agentUnitPath?.includes(unit) && !facts.humanUnitPaths.some((path) => path.includes(unit)))
        continue;
    }
    changed.push(call.id);
  }
  await invalidateUnclaimedReviews(tx, changed);
}
