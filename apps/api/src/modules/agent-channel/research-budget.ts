import { RESEARCH_REFUSAL_SENTENCES } from "@ocw/contracts";
import { botTasks, researchRuns as runs, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { HttpError } from "../../lib/errors";
import type { AgentTurnRow } from "./claim";

export type ResearchRow = typeof runs.$inferSelect;
export const closedResearch = () =>
  new HttpError(409, "research_closed", RESEARCH_REFUSAL_SENTENCES.research_closed);

/** The caller has locked the delivered turn. A task id must belong to the controlling turn of this requester.
 * Reading the card or being a viewer in the thread never gives authority over a research budget. */
export async function researchBudgetFor(tx: Tx, turn: AgentTurnRow): Promise<ResearchRow | HttpError | null> {
  if (!turn.taskId) return null;
  const [task] = await tx
    .select()
    .from(botTasks)
    .where(
      and(
        eq(botTasks.id, turn.taskId),
        eq(botTasks.organizationId, turn.organizationId),
        eq(botTasks.agentId, turn.agentId),
        eq(botTasks.conversationId, turn.conversationId),
      ),
    )
    .for("update");
  if (!task) return closedResearch();
  if (task.kind !== "research" || task.startedEventId === turn.eventId) return null;
  if (
    task.requesterUserId !== turn.userId ||
    task.currentEventId !== turn.eventId ||
    task.status !== "running" ||
    Date.parse(task.deadlineAt) <= Date.now()
  )
    return closedResearch();
  const [run] = await tx
    .select()
    .from(runs)
    .where(and(eq(runs.taskId, task.id), eq(runs.organizationId, turn.organizationId)))
    .for("update");
  if (
    !run ||
    run.endReason ||
    run.reportMessageId ||
    ["done", "stopped", "partial", "failed"].includes(run.phase)
  )
    return closedResearch();
  return run;
}

export function budgetRefusal(run: ResearchRow, amount: { searches: number; reads: number }) {
  if (run.searchesUsed + amount.searches > run.maxSearches)
    return new HttpError(429, "budget_searches", RESEARCH_REFUSAL_SENTENCES.budget_searches);
  if (run.readsUsed + amount.reads > run.maxReads)
    return new HttpError(429, "budget_reads", RESEARCH_REFUSAL_SENTENCES.budget_reads);
  return null;
}
export async function chargeResearchBudget(
  tx: Tx,
  run: ResearchRow,
  amount: { searches: number; reads: number },
) {
  const refused = budgetRefusal(run, amount);
  if (refused) throw refused;
  await tx
    .update(runs)
    .set({
      searchesUsed: sql`${runs.searchesUsed}+${amount.searches}`,
      readsUsed: sql`${runs.readsUsed}+${amount.reads}`,
      updatedAt: new Date().toISOString(),
    })
    .where(and(eq(runs.taskId, run.taskId), eq(runs.organizationId, run.organizationId)));
}
