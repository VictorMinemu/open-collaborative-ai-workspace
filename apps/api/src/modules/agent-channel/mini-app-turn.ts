import {
  BUILTIN_TOOLS,
  miniAppLimits as limits,
  MINI_APP_TOOL_FLAGS,
  type MiniAppToolName,
  type MiniAppToolRefusal,
  miniAppToolRefused,
  TurnToolFlags,
} from "@ocw/contracts";
import {
  agentChains,
  agentToolCalls,
  agentTurns,
  approvalRequests,
  botTasks,
  conversations,
  messages,
  type Tx,
  tenantOf,
} from "@ocw/db";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { activeApprovalTask, approvalParent, approvalSourceTurn } from "../approval";
import { miniAppToolsForTurn } from "../bot-capabilities";
import { channelFacts, convTopic, lockAgentReplyStream, lockNextSeq } from "../chat";
import type { MiniApps } from "../mini-apps";
import { channelResource } from "../organization";
import type { CellPrincipal } from "./auth";
import {
  type AgentTurnRow,
  auditUnknownTurn,
  claimToolCall,
  finishToolCall,
  liveTurn,
  taintReturnTurns,
} from "./claim";
import { conversationAudience, isOneHumanDm } from "./memory-files";
import { turnAtCap } from "./tool-calls";

export interface AppCall {
  ctx: MiniApps;
  cell: CellPrincipal;
  tool: MiniAppToolName;
  eventId: string;
  userId: string;
  agentId: string;
  conversationId: string;
  messageId: string;
  started: number;
}

export async function appCall(
  ctx: MiniApps,
  cell: CellPrincipal,
  tool: MiniAppToolName,
  eventId: string,
): Promise<AppCall | null> {
  return ctx.core.db.withTenant({ organizationId: cell.organizationId }, async (tx) => {
    const [identity] = await tx
      .select({
        userId: agentTurns.userId,
        agentId: agentTurns.agentId,
        conversationId: agentTurns.conversationId,
        messageId: agentTurns.messageId,
      })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, eventId));
    if (!identity) {
      await auditUnknownTurn(tx, ctx.core, { cell, tool, reason: "unknown_turn" });
      return null;
    }
    return { ...identity, eventId, tool, ctx, cell, started: Date.now() };
  });
}

export const requester = (p: AppCall) => ({ organizationId: p.cell.organizationId, userId: p.userId });
export const claimInput = (p: AppCall, turn: AgentTurnRow) => ({
  cell: p.cell,
  tool: p.tool,
  turn,
  flags: MINI_APP_TOOL_FLAGS[p.tool],
  web: false,
  sourceKind: "builtin" as const,
  sourceId: null,
  target: null,
  metadata: { eventId: turn.eventId },
});

export async function denyAppCall(
  tx: Tx,
  p: AppCall,
  code: MiniAppToolRefusal = "app_unavailable",
  reason?: string,
) {
  const [turn] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, p.eventId));
  if (turn && turn.agentId === p.agentId && turn.userId === p.userId) {
    await claimToolCall(tx, p.ctx.core, {
      ...claimInput(p, turn),
      reason: turn.stoppedAt ? "turn_stopped" : (reason ?? code),
    });
  } else {
    await auditUnknownTurn(tx, p.ctx.core, { cell: p.cell, tool: p.tool, reason: "unknown_turn" });
  }
  return miniAppToolRefused(code);
}

export async function finishAppCall(tx: Tx, p: AppCall, callId: string, status: "ok" | "error" | "blocked") {
  await finishToolCall(tx, p.ctx.core, {
    callId,
    status,
    cell: p.cell,
    durationMs: Date.now() - p.started,
    metadata: { eventId: p.eventId },
  });
}

async function messageOnTurn(tx: Tx, turn: AgentTurnRow) {
  const [message] = await tx
    .select({ id: messages.id, threadId: messages.threadId })
    .from(messages)
    .where(
      and(
        eq(messages.id, turn.messageId),
        eq(messages.conversationId, turn.conversationId),
        isNull(messages.deletedAt),
      ),
    );
  return message;
}

/** Resolve identifiers from the delivery ledger again after every external step. A
 * live return cannot inherit broader rights from a previous or now-stopped turn. */
export async function activeAppTurn(tx: Tx, p: AppCall) {
  const { ctx, agentId, userId, eventId, conversationId, tool } = p;
  if (tenantOf(tx).userId !== userId) return null;
  if (tool === BUILTIN_TOOLS.appQuery) await lockNextSeq(tx, convTopic(conversationId));
  else await lockAgentReplyStream(tx, conversationId, p.messageId);
  const [base] = await tx.select().from(agentTurns).where(eq(agentTurns.eventId, eventId)).for("update");
  if (
    !base ||
    base.stoppedAt ||
    base.doneAt ||
    base.agentId !== agentId ||
    base.userId !== userId ||
    base.conversationId !== conversationId ||
    base.messageId !== p.messageId ||
    !base.tools.includes(tool)
  )
    return null;
  const turn = await liveTurn(tx, ctx.core, p);
  if (!turn) return null;
  const [conv] = await tx.select().from(conversations).where(eq(conversations.id, conversationId));
  const message = await messageOnTurn(tx, turn);
  if (!conv || conv.archivedAt || !message) return null;

  const source = await approvalSourceTurn(tx, turn);
  const parent = await approvalParent(tx, source.eventId);
  const task = await activeApprovalTask(tx, source);
  if (source.taskId) {
    if (!task || (parent && parent.turn.taskId !== source.taskId)) return null;
    const [row] = await tx
      .select({ kind: botTasks.kind })
      .from(botTasks)
      .where(eq(botTasks.id, source.taskId))
      .for("update");
    if (row?.kind !== "task") return null;
  }
  if (parent && !task) return null;
  const lineage = [turn, ...(source.eventId === eventId ? [] : [source]), ...(parent ? [parent.turn] : [])];
  for (const t of lineage) {
    if (
      t.agentId !== agentId ||
      t.userId !== userId ||
      t.conversationId !== conversationId ||
      t.stoppedAt ||
      Date.now() - Date.parse(t.createdAt) >= limits.receiptMs ||
      !t.tools.includes(tool) ||
      !(await messageOnTurn(tx, t))
    )
      return null;
    if (t.chainId) {
      const [chain] = await tx.select().from(agentChains).where(eq(agentChains.id, t.chainId));
      if (
        chain?.status !== "active" ||
        chain.conversationId !== conversationId ||
        chain.humanUserId !== userId
      )
        return null;
    }
  }
  // A continuation whose action is no longer approved cannot be interpreted as a new call.
  const [review] = await tx
    .select({ id: approvalRequests.id, eventId: approvalRequests.eventId, status: approvalRequests.status })
    .from(approvalRequests)
    .where(and(eq(approvalRequests.cardMessageId, turn.messageId), eq(approvalRequests.kind, "tool.call")));
  if (
    review &&
    (review.status !== "approved" || review.eventId !== source.eventId || source.eventId === eventId)
  )
    return null;
  const audience = await conversationAudience(tx, turn);
  const readers = Array.from(new Set(audience.userIds)).sort();
  if (audience.unbounded || !readers.includes(userId)) return null;
  const actor = { kind: "agent" as const, agentId, onBehalfOfUserId: userId };
  if (
    !(
      await ctx.perms.decide(
        tx,
        actor,
        "channel.read",
        channelResource(await channelFacts(tx, conv, { kind: "agent", id: agentId })),
        channelResource(await channelFacts(tx, conv, { kind: "user", id: userId })),
      )
    ).allowed
  )
    return null;

  const tainted = !!task?.tainted || lineage.some((t) => t.tainted || t.sessionOutputRead || t.memberData);
  const offer = await miniAppToolsForTurn(tx, ctx.core, ctx.perms, {
    agentId,
    humanUserId: userId,
    conversationKind: turn.conversationKind,
    origin: source.originKind,
    tainted,
  });
  const current = offer.find(([name]) => name === tool)?.[1];
  const delivered = TurnToolFlags.safeParse(turn.toolFlags[tool]);
  if (
    !current ||
    !delivered.success ||
    current.sideEffecting !== delivered.data.sideEffecting ||
    current.untrustedOutput !== delivered.data.untrustedOutput
  )
    return null;
  if (tainted && current.sideEffecting && !current.approval) return null;
  const solo = await isOneHumanDm(tx, conversationId, userId);
  return {
    turn,
    source,
    parent,
    task,
    tainted,
    readers,
    solo,
    message,
    review,
    current,
    delivered: delivered.data,
  };
}
export type ActiveAppTurn = NonNullable<Awaited<ReturnType<typeof activeAppTurn>>>;

/** The turn is locked. Serialize an agent's and a member's daily draft budgets
 * before counting admission, including a stage that is still being compiled. */
export async function appCallAtLimit(tx: Tx, p: AppCall) {
  if (await turnAtCap(tx, p.eventId, false)) return true;
  const draft = p.tool === BUILTIN_TOOLS.appDraft;
  if (draft)
    for (const key of ["agent:" + p.agentId, "user:" + p.userId]) {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${"mini-app-daily:" + p.cell.organizationId + ":" + key},0))`,
      );
    }
  const limit = draft
    ? limits.botDrafts
    : p.tool === BUILTIN_TOOLS.appQuery
      ? limits.botReads
      : limits.botChanges;
  const c = agentToolCalls;
  const [budget] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(c)
    .where(and(eq(c.eventId, p.eventId), eq(c.tool, p.tool), eq(c.decision, "allowed")));
  if (!budget || budget.n >= limit) return true;
  if (!draft) return false;
  const result = await tx.execute<{ person: number; bot: number }>(sql`
    select count(*) filter(where user_id=${p.userId}::uuid)::int person,
           count(*) filter(where agent_id=${p.agentId}::uuid)::int bot
    from app.agent_tool_calls where organization_id=${p.cell.organizationId}::uuid
      and tool='ocw_app_draft' and decision='allowed' and created_at>clock_timestamp()-interval '1 day'
      and (user_id=${p.userId}::uuid or agent_id=${p.agentId}::uuid)`);
  const [daily] = result.rows;
  return !daily || Math.max(daily.person, daily.bot) >= limits.botDailyDrafts;
}

/** A read in a child, continuation or consultation must taint later turns even
 * if the result is withheld during a subsequent visibility or digest check. */
export async function taintAppRead(tx: Tx, live: ActiveAppTurn) {
  const ids = Array.from(
    new Set([live.turn.eventId, live.source.eventId, ...(live.parent ? [live.parent.turn.eventId] : [])]),
  );
  await tx.update(agentTurns).set({ tainted: true }).where(inArray(agentTurns.eventId, ids));
  if (live.task) await tx.update(botTasks).set({ tainted: true }).where(eq(botTasks.id, live.task.id));
  for (const eventId of ids) await taintReturnTurns(tx, eventId);
}
