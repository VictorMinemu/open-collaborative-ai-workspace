import {
  type ApprovalRequestStatus,
  canonicalJson,
  DELEGATE_TOOL,
  QuorumObligation,
  QuorumProgress,
} from "@ocw/contracts";
import { approvalReviewBindings as bindings, orgUnits, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { sha256Hex } from "../../lib/crypto";
import { conflict, forbidden } from "../../lib/errors";
import { type ApprovalRow, recordReviewVote, reviewVotes } from "../approval";
import { legacyGroup, lockPolicySnapshot } from "./binding";
import { reviewProgress, seatProgress } from "./obligations";
import { approvalFactsFor, loadToolApprovalPolicies } from "./policies";
import { reviewerGroups } from "./policy-roster";
import { applicablePolicies } from "./resolve";

interface Subject {
  requesterId: string;
  agentId: string;
  unitId: string | null;
}
const stale = () => conflict("Review the current request.", "approval_action_changed");
const digest = (value: unknown) => sha256Hex(canonicalJson(value));
const storedObligations = z.array(QuorumObligation).min(1).max(100);
const roster = (groups: QuorumObligation[]) =>
  [...new Set(groups.flatMap((o) => o.groups.flatMap((g) => g.eligibleIds)))].sort();

/** The approval kind is server-apply. A policy can require additional votes here but
 * never makes this builtin eligible for tool.call grants or remembered scopes. */
async function resolve(tx: Tx, s: Subject) {
  await lockPolicySnapshot(tx);
  const facts = await approvalFactsFor(tx, { userId: s.requesterId, agentId: s.agentId });
  if (s.unitId) {
    const [unit] = await tx.select({ path: orgUnits.path }).from(orgUnits).where(eq(orgUnits.id, s.unitId));
    if (!unit) throw stale();
    facts.agentUnitPath = unit.path;
  }
  const rules = applicablePolicies(await loadToolApprovalPolicies(tx), facts, DELEGATE_TOOL).sort((a, b) =>
    a.id.localeCompare(b.id),
  );
  const obligations: QuorumObligation[] = [];
  for (const rule of rules) {
    if (rule.quorum?.amount || (rule.quorum && rule.mode !== "always")) throw stale();
    if (rule.mode !== "always") continue;
    if (rule.quorum)
      obligations.push({
        policyId: rule.id,
        groups: await reviewerGroups(tx, rule.quorum.groups, rule.scopeUnitId, [s.requesterId]),
      });
    const legacy = legacyGroup(rule);
    if (legacy)
      obligations.push({
        policyId: rule.id,
        groups: await reviewerGroups(tx, [legacy], rule.scopeUnitId, [s.requesterId], false, true),
      });
  }
  if (obligations.length > 100 || roster(obligations).length > 100) throw stale();
  const policy = digest([
    "delegation.signatures",
    1,
    tenantOf(tx).organizationId,
    s.requesterId,
    s.agentId,
    s.unitId,
    rules.map((r) => [
      r.id,
      r.version,
      r.scopeUnitId,
      r.scopePath,
      r.mode,
      r.approverKind,
      r.approverUserIds,
      r.quorum ?? null,
    ]),
  ]);
  return { policy, obligations };
}
export async function freezeDelegationReview(tx: Tx, row: ApprovalRow, s: Subject) {
  if (row.requestedForUserId !== s.requesterId || tenantOf(tx).userId !== s.requesterId) throw forbidden();
  const { policy, obligations } = await resolve(tx, s);
  const commitment = digest([policy, obligations]);
  if (obligations.length) {
    await tx.insert(bindings).values({
      organizationId: row.organizationId,
      userId: s.requesterId,
      approvalId: row.id,
      commitment,
      eligibleIds: roster(obligations),
      obligations,
      requesterRequired: true,
    });
  }
  return commitment;
}

export async function delegationReviewState(tx: Tx, row: ApprovalRow, s: Subject) {
  const current = await resolve(tx, s);
  const [bound] = await tx.select().from(bindings).where(eq(bindings.approvalId, row.id));
  if (!bound) {
    if (current.obligations.length) throw stale();
    return {
      commitment: digest([current.policy, []]),
      eligible: [] as string[],
      complete: row.status === "approved" && row.decidedBy === s.requesterId,
      canDecide: (id: string) => id === s.requesterId && row.status === "pending",
      decided: (id: string) => row.decidedBy === id,
      progress: () => null,
      independent: false,
    };
  }
  if (bound.userId !== s.requesterId || !bound.requesterRequired || bound.invalidatedAt) throw stale();
  const saved = storedObligations.parse(bound.obligations);
  if (
    bound.commitment !== digest([current.policy, saved]) ||
    digest(bound.eligibleIds) !== digest(roster(saved)) ||
    current.obligations.length !== saved.length
  )
    throw stale();
  const obligations = saved.map((entry, i) => ({
    ...entry,
    groups: entry.groups.map((group, j) => ({
      ...group,
      eligibleIds: group.eligibleIds.filter((id) =>
        current.obligations[i]?.groups[j]?.eligibleIds.includes(id),
      ),
    })),
  }));
  const eligible = roster(obligations);
  for (const o of obligations) {
    const capacity = seatProgress(o.groups, eligible);
    if (capacity.completed !== capacity.required) throw stale();
  }
  const votes = await reviewVotes(tx, row.id);
  const yes = votes.filter((v) => v.decision === "approve").map((v) => v.id);
  const confirmed = !!bound.confirmedAt;
  const progress = reviewProgress(obligations, yes, s.requesterId, true, confirmed);
  const decided = (id: string) => (id === s.requesterId ? confirmed : votes.some((v) => v.id === id));
  const canDecide = (id: string) =>
    row.status === "pending" && !decided(id) && (s.requesterId === id || eligible.includes(id));
  return {
    commitment: bound.commitment,
    eligible,
    independent: true,
    canDecide,
    decided,
    complete: progress.satisfied && !votes.some((v) => v.decision === "deny"),
    progress: (id: string, status: ApprovalRequestStatus) => {
      const own = votes.find((v) => v.id === id);
      return QuorumProgress.parse({
        groups: progress.groups,
        required: progress.groups.reduce((n, g) => n + g.required, 0),
        completed: progress.groups.reduce((n, g) => n + g.completed, 0),
        state: status === "failed" ? "review_again" : status,
        amount: null,
        canDecide: status === "pending" && canDecide(id),
        ownDecision: own ? (own.decision === "approve" ? "approved" : "denied") : null,
        ...(id === s.requesterId
          ? { requesterConfirmation: { confirmed, canConfirm: status === "pending" && canDecide(id) } }
          : {}),
      });
    },
  };
}
export async function decideDelegationReview(
  tx: Tx,
  row: ApprovalRow,
  s: Subject,
  actor: string,
  outcome: "approved" | "denied",
) {
  const live = await delegationReviewState(tx, row, s);
  if (actor !== tenantOf(tx).userId || !live.canDecide(actor)) throw forbidden();
  const personal = actor === s.requesterId;
  if (!live.independent) return { pending: false, personal };
  await recordReviewVote(tx, row, actor, outcome, personal);
  const after = await delegationReviewState(tx, row, s);
  return { pending: outcome === "approved" && !after.complete, personal };
}
