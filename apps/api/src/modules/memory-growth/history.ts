import {
  GrowthAutomationDraft,
  type GrowthHistory,
  GrowthModel,
  type GrowthRunDetail,
  GrowthSkillDraft,
  type GrowthState,
  memoryPathKey,
} from "@ocw/contracts";
import {
  approvalRequests,
  memoryGrowthRuns,
  memoryGrowthSteps,
  memoryGrowthSuggestions,
  type Tx,
} from "@ocw/db";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { HttpError, notFound } from "../../lib/errors";
import { createConversationAccess, pointersFor } from "../chat";
import { AuthzDeniedError } from "../organization";
import { currentProof } from "./guard";
import type { GrowthDeps } from "./index";
import { previousPasses } from "./pass-status";
import { isoWeek } from "./patches";
import { type GrowthRun, ownerPolicy, runSummary } from "./settings";

const t = memoryGrowthRuns;
const byOwner = (agentId: string, userId: string) =>
  and(eq(t.agentId, agentId), eq(t.ownerUserId, userId), isNull(t.clearedAt));
export async function growthHistory(
  tx: Tx,
  deps: GrowthDeps,
  agentId: string,
  cursor?: string,
): Promise<GrowthHistory> {
  const { ownerUserId } = await ownerPolicy(tx, deps, agentId);
  const owner = byOwner(agentId, ownerUserId);
  if (cursor) {
    const [anchor] = await tx
      .select({ id: t.id })
      .from(t)
      .where(and(owner, eq(t.id, cursor)));
    if (!anchor) throw notFound();
  }
  // Keep the database timestamp precision when several runs have the same millisecond.
  const before = cursor
    ? sql`(${t.createdAt},${t.id})<(select created_at,id from app.memory_growth_runs where id=${cursor} and agent_id=${agentId} and owner_user_id=${ownerUserId} and cleared_at is null)`
    : undefined;
  const rows = await tx
    .select()
    .from(t)
    .where(and(owner, before))
    .orderBy(desc(t.createdAt), desc(t.id))
    .limit(26);
  const runs: GrowthHistory["runs"] = [];
  for (const row of rows.slice(0, 25)) runs.push(await runSummary(tx, row));
  return { runs, cursor: rows.length > 25 ? runs.at(-1)!.id : null };
}

function hidden(error: unknown) {
  if (
    error instanceof AuthzDeniedError ||
    (error instanceof HttpError && [403, 404].includes(error.statusCode))
  )
    return;
  throw error;
}
async function visibleChanges(tx: Tx, deps: GrowthDeps, run: GrowthRun) {
  const changes: GrowthRunDetail["changes"] = [];
  const actor = { kind: "user" as const, userId: run.ownerUserId };
  for (const { fileId, version } of run.changes) {
    try {
      const file = await deps.memory.readFile(tx, actor, { fileId });
      const revision = await deps.memory.readRevision(tx, actor, fileId, version);
      if (file.outsideContent || revision.author.kind !== "agent" || revision.author.id !== run.agentId)
        continue;
      const week =
        run.windowEnd && memoryPathKey(file.path) === "weekly-log.md"
          ? isoWeek(new Date(run.windowEnd))
          : null;
      const linked =
        week && [revision.content, file.content].every((text) => text.split(/\r?\n/u).includes(`## ${week}`));
      changes.push({ fileId, version, path: file.path, scopeId: file.scopeId, ...(linked ? { week } : {}) });
    } catch (error) {
      hidden(error);
    }
  }
  return changes;
}
async function visibleSuggestions(tx: Tx, deps: GrowthDeps, run: GrowthRun) {
  const t = memoryGrowthSuggestions,
    a = approvalRequests;
  const items = await tx
    .select({
      item: t,
      approvalStatus: a.status,
      card: a.cardMessageId,
      expired: sql<boolean>`${t.expiresAt} <= now()`,
    })
    .from(t)
    .leftJoin(a, and(eq(t.approvalRequestId, a.id), eq(a.requestedForUserId, run.ownerUserId)))
    .where(and(eq(t.runId, run.id), eq(t.agentId, run.agentId), eq(t.ownerUserId, run.ownerUserId)))
    .orderBy(t.createdAt)
    .limit(32);
  const suggestions: GrowthRunDetail["suggestions"] = [];
  const pointers = await pointersFor(
    tx,
    createConversationAccess(deps.core),
    run.ownerUserId,
    items.flatMap(({ card }) => (card ? [card] : [])),
  );
  for (const { item, approvalStatus, expired, card } of items) {
    let state = item.state;
    if (expired && state === "pending") state = "expired";
    if (!item.payload && state === "pending") continue;
    if (approvalStatus === "applied") state = "applied";
    if (approvalStatus === "denied") state = "declined";
    if (approvalStatus === "expired") state = "expired";
    if (approvalStatus === "failed" && state === "pending") state = "stale";
    // Closed decisions may contribute a safe outcome. Never resurrect the card or its origin links.
    if (state === "pending" && !(await currentProof(tx, deps, item, false))) continue;
    const pending = state === "pending";
    let approvalId: string | null = null;
    if (item.approvalRequestId && pending) {
      if (approvalStatus !== "pending") continue;
      try {
        // Shared memory and skill reviews come from the member. Personal proposals name their agent.
        const fromMember =
          item.action === "memory" || (item.action === "improvement" && item.scopeId !== null);
        const proposer = fromMember ? null : run.agentId;
        if (!(await deps.approvals.hasPendingLink(tx, item.approvalRequestId, proposer))) continue;
        approvalId = item.approvalRequestId;
      } catch (err) {
        hidden(err);
        continue;
      }
    }
    const pointer = approvalId && card ? pointers.get(card) : undefined;
    // Only the card's current reader may see its proposed title and schedule.
    const automation =
      pointer && item.action === "automation"
        ? GrowthAutomationDraft.safeParse(item.payload?.draft).data
        : null;
    const skill =
      pointer && item.action === "skill" ? GrowthSkillDraft.safeParse(item.payload?.draft).data : null;
    suggestions.push({
      ...(automation
        ? { name: automation.name, schedule: automation.schedule }
        : skill
          ? { name: skill.title ?? skill.name }
          : {}),
      id: item.id,
      action: item.action,
      state,
      observations: pending ? item.observations : 0,
      approvalId,
      conversationId: pointer?.conversationId ?? null,
      messageId: pointer?.cardMessageId ?? null,
      skillId: pending ? item.skillId : null,
    });
  }
  return suggestions;
}
const stateOf: Record<typeof memoryGrowthSteps.$inferSelect.state, GrowthState> = {
  reserved: "queued",
  dispatching: "running",
  accounted: "running",
  completed: "completed",
  incomplete: "incomplete",
  refused: "refused",
};
export async function growthDetail(
  tx: Tx,
  deps: GrowthDeps,
  agentId: string,
  runId: string,
): Promise<GrowthRunDetail> {
  const { ownerUserId } = await ownerPolicy(tx, deps, agentId);
  const [run] = await tx
    .select()
    .from(t)
    .where(and(byOwner(agentId, ownerUserId), eq(t.id, runId)));
  if (!run) throw notFound();
  const steps = await tx
    .select()
    .from(memoryGrowthSteps)
    .where(eq(memoryGrowthSteps.runId, run.id))
    .orderBy(memoryGrowthSteps.createdAt, memoryGrowthSteps.purpose);
  const outcomes = await previousPasses(tx, run);
  const model = GrowthModel.safeParse(steps.find((step) => step.usage)?.model).data;
  return {
    ...(await runSummary(tx, run)),
    ...(model && model.backend !== "chatgpt_plan" ? { model } : {}),
    changes: await visibleChanges(tx, deps, run),
    suggestions: await visibleSuggestions(tx, deps, run),
    steps: outcomes.length
      ? outcomes
      : steps.map(({ purpose, state, reason }) => ({
          purpose,
          state: state === "completed" && reason ? "refused" : stateOf[state],
          reason,
        })),
  };
}
