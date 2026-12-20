import { MAX_TOOL_CALLS_PER_TURN, MAX_WEB_CALLS_PER_TURN } from "@ocw/contracts";
import { botTasks as K, agentTurns as T, type Tx } from "@ocw/db";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { approvalParent } from "../approval";
import type { AgentTurnRow } from "./claim";

export const WEB_SEARCHES_PER_TURN = 5;
export const WEB_PAGES_PER_TURN = 10;
export const SEARCH_CALLS_PER_TURN = 10;

/** Obtain the task lock before a turn lock, even in the legacy read routes
 * with their own counters. Ordinary non-task turns never take this lock. */
export async function lockToolTask(tx: Tx, eventId: string) {
  const [task] = await tx
    .select({ id: K.id, helpers: K.helpersAttached })
    .from(K)
    .innerJoin(T, eq(T.taskId, K.id))
    .where(and(eq(T.eventId, eventId), eq(K.kind, "task"), isNotNull(T.backgroundScopeHash)))
    .for("update", { of: K });
  return task;
}

export async function promoteTaskMark(
  tx: Tx,
  eventId: string,
  mark: "tainted" | "memberData" | "sessionOutputRead",
) {
  const task = await lockToolTask(tx, eventId);
  if (!task) return;
  // Keep the original anchor marked even once done. A later child can still
  // inherit authority from it while its task waits for a scheduled turn.
  if (mark === "tainted") await tx.update(K).set({ tainted: true }).where(eq(K.id, task.id));
  await tx
    .update(T)
    .set({ [mark]: true })
    .where(and(eq(T.taskId, task.id), eq(T[mark], false)));
}

type Debit = {
  ordinary: boolean;
  count?: boolean;
  web?: boolean;
  webSearch?: boolean;
  webPage?: number;
  searchCall?: boolean;
};
export function overSharedBudget(parent: AgentTurnRow, c: Debit) {
  return (
    (c.ordinary && parent.toolCalls >= MAX_TOOL_CALLS_PER_TURN) ||
    (c.web && parent.webCalls >= MAX_WEB_CALLS_PER_TURN) ||
    (c.webSearch && parent.webSearches >= WEB_SEARCHES_PER_TURN) ||
    (c.webPage !== undefined && parent.webPages + c.webPage > WEB_PAGES_PER_TURN) ||
    (c.searchCall && parent.searchCalls >= SEARCH_CALLS_PER_TURN)
  );
}
/** Runs after the local conditional claim succeeds and while the same task
 * and anchor are locked. A rejected local call incurs no shared debit. */
export async function chargeParent(tx: Tx, parent: AgentTurnRow, c: Debit) {
  if (!(c.ordinary && c.count !== false) && !c.web && !c.webSearch && !c.webPage && !c.searchCall) return;
  await tx
    .update(T)
    .set({
      ...(c.ordinary && c.count !== false ? { toolCalls: sql`${T.toolCalls}+1` } : {}),
      ...(c.web ? { webCalls: sql`${T.webCalls}+1` } : {}),
      ...(c.webSearch ? { webSearches: sql`${T.webSearches}+1` } : {}),
      ...(c.webPage ? { webPages: sql`${T.webPages}+${c.webPage}` } : {}),
      ...(c.searchCall ? { searchCalls: sql`${T.searchCalls}+1` } : {}),
    })
    .where(eq(T.eventId, parent.eventId));
}

export async function parentAtCap(tx: Tx, eventId: string, web: boolean) {
  const binding = await approvalParent(tx, eventId);
  if (!binding) return true;
  const [parent] = await tx.select().from(T).where(eq(T.eventId, binding.turn.eventId)).for("update");
  return !parent || !!parent.stoppedAt || overSharedBudget(parent, { ordinary: true, web });
}
