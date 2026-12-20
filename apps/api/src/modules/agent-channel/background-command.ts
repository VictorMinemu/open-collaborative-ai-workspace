import { type BackgroundDenial, type BackgroundTool, TurnToolFlags } from "@ocw/contracts";
import { backgroundRequests as R, agentTurns as T, type Tx } from "@ocw/db";
import { and, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";
import { HttpError, notFound } from "../../lib/errors";
import type { CellPrincipal } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";
import { type BotTaskRow, isActiveTask, lockOrganizationTasks, lockTask } from "./tasks";

export const refusedBackground = (code: BackgroundDenial) => ({ ok: false as const, code });
type Denied = ReturnType<typeof refusedBackground>;
type Origin = { eventId: string; agentId: string; requestId?: string };
type Scope = { turn: AgentTurnRow; task: BotTaskRow | null; repeated: boolean };
class ClaimDenied extends Error {}

/** Never accept an actor, task or audience from a tool. Rediscover the
 * requester under the cell tenant, then lock the current controlling turn. */
export async function backgroundCommand<A extends { ok: true }>(
  core: Core,
  cell: CellPrincipal,
  tool: BackgroundTool,
  p: Origin,
  perform: (tx: Tx, scope: Scope) => Promise<A | Denied>,
): Promise<A | Denied> {
  const { organizationId } = cell;
  const target = await core.db.withTenant({ organizationId }, async (tx) => {
    const [t] = await tx
      .select({ userId: T.userId, taskId: T.taskId })
      .from(T)
      .where(and(eq(T.eventId, p.eventId), eq(T.agentId, p.agentId), isNull(T.privateKind)));
    if (!t)
      await auditUnknownTurn(tx, core, {
        cell,
        tool,
        reason: "unknown_turn",
        metadata: { eventId: p.eventId, agentId: p.agentId },
      });
    return t;
  });
  if (!target) throw notFound();
  try {
    return await core.db.withTenant({ organizationId, userId: target.userId }, async (tx) => {
      await lockOrganizationTasks(tx);
      const task = target.taskId ? await lockTask(tx, target.taskId) : null;
      const [head] = await tx
        .select({ eventId: T.eventId })
        .from(T)
        .where(and(eq(T.eventId, p.eventId), eq(T.userId, target.userId), isNull(T.privateKind)))
        .for("update");
      const turn = head ? await liveTurn(tx, core, p) : null;
      if (!turn || turn.doneAt || turn.chainId || turn.taskId !== target.taskId)
        return refusedBackground("not_in_turn");
      const flags = TurnToolFlags.safeParse(turn.toolFlags[tool]);
      if (!flags.success || !turn.tools.includes(tool) || flags.data.sideEffecting)
        return refusedBackground("not_in_turn");
      if (turn.taskId) {
        if (!task || !isActiveTask(task) || new Date(task.deadlineAt) <= new Date())
          return refusedBackground("stopped");
        if (
          task.kind !== "task" ||
          turn.originKind !== "task" ||
          turn.originRef !== task.id ||
          task.agentId !== turn.agentId ||
          task.requesterUserId !== turn.userId ||
          task.conversationId !== turn.conversationId ||
          task.currentEventId !== turn.eventId
        )
          return refusedBackground("not_in_turn");
      }
      const [seen] = p.requestId
        ? await tx.select({ id: R.requestId }).from(R).where(eq(R.requestId, p.requestId))
        : [];
      const outcome = await perform(tx, { turn, task, repeated: !!seen });
      const claim = await claimToolCall(tx, core, {
        cell,
        turn,
        tool,
        flags: flags.data,
        web: false,
        sourceKind: "builtin",
        sourceId: null,
        target: turn.taskId,
        reason: outcome.ok ? null : outcome.code,
        countCall: !seen,
        metadata: { eventId: turn.eventId, ...(turn.taskId ? { taskId: turn.taskId } : {}) },
      });
      if (outcome.ok && !claim.allowed) throw new ClaimDenied();
      return outcome;
    });
  } catch (error) {
    if (error instanceof ClaimDenied) return refusedBackground("limit");
    if (error instanceof HttpError && error.statusCode === 409) return refusedBackground("conflict");
    throw error;
  }
}
