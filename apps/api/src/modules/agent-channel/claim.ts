import { randomUUID } from "node:crypto";
import { MAX_TOOL_CALLS_PER_TURN, MAX_WEB_CALLS_PER_TURN, type TurnToolFlags } from "@ocw/contracts";
import { agentChainHops, agentChains, agentToolCalls, agentTurns, conversations, type Tx } from "@ocw/db";
import { and, eq, isNull, lt, lte, type SQL, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { conflict } from "../../lib/errors";
import { BOT_TURN_KINDS, createConversationAccess } from "../chat";
import type { PreparedApproval } from "../tool-approval";
import type { CellPrincipal } from "./auth";

/**
 * The one claim of a tool call against its delivered turn (D-08, 07.4-11): the per-turn caps and the taint rule in ONE
 * conditional UPDATE (race-free: concurrent calls of one turn serialise on the row lock and the WHERE clause is
 * re-checked, so at most the cap is ever allowed), then the `agent_tool_calls` row and the `bot.tool_call` audit. Shared
 * by the tool gate (`/tool-calls`) and the proxy routes (`/http-requests`, later `/connectors/*`), so every path claims
 * the same way. A call refused before the claim (`reason` set) is recorded and audited the same way, without touching
 * the turn. No external call ever happens here: the caller does that after its transaction commits.
 */

export type AgentTurnRow = typeof agentTurns.$inferSelect;

export type ClaimSourceKind = "builtin" | "mcp" | "plugin" | "vault";

export interface ClaimedCall {
  callId: string;
  allowed: boolean;
  reason: string | null;
}

/** The `clientKind` / `sessionId` every cell-initiated audit row carries. */
export const cellAuditBase = (cell: CellPrincipal) => ({
  clientKind: "agent",
  sessionId: `cell:${cell.credentialId}`,
});

import {
  chargeParent,
  lockToolTask,
  overSharedBudget,
  promoteTaskMark,
  SEARCH_CALLS_PER_TURN,
  WEB_PAGES_PER_TURN,
  WEB_SEARCHES_PER_TURN,
} from "./private-budget";

export async function claimToolCall(
  tx: Tx,
  core: Core,
  p: {
    cell: CellPrincipal;
    turn: AgentTurnRow;
    tool: string;
    flags: TurnToolFlags;
    /** A web call: also counted against the turn's web cap. */
    web: boolean;
    /** 07.28. Count one web search, n web pages or one internal search on its own budget. */
    webSearch?: boolean;
    webPage?: number;
    searchCall?: boolean;
    sourceKind: ClaimSourceKind;
    sourceId: string | null;
    target: string | null;
    /** A refusal decided before the claim: recorded and audited, the turn is not touched. */
    reason: string | null;
    /**
     * False for a tool whose own route counts the call (the memory tools, WINDOWS 148): the cap and the taint are
     * checked here but the call is not counted, so a call the cell also gates counts once. Default true.
     */
    countCall?: boolean;
    /** Extra audit metadata (ids, counts and hosts only: never arguments, paths, queries or results). */
    metadata?: Record<string, unknown>;
    /**
     * 07.5-11 (D-02, D-04, APPROVE-02, APPROVE-04): the approval whose one-use grant `approvalForCall` just consumed for
     * THIS call, in this transaction. The claim then omits the taint condition for this one UPDATE (a person approved
     * exactly this action), records `agent_tool_calls.approval_id` and audits `approvalId` and `grant: true`. The caps
     * still apply, and untrusted output still taints the turn afterwards; every other call of the turn is unchanged.
     */
    grantApprovalId?: string | null;
    prepared?: PreparedApproval | undefined;
    /**
     * 07.15 D-17 (PD-06): a file read (`ocw_attachment_read`) is counted on the turn's own attachment counters instead
     * of the cap of 8: the conditional UPDATE checks `attachment_reads < maxReads` and `attachment_chars < maxChars`
     * (not `tool_calls`) and adds one read. The characters a read returns are added by its route afterwards.
     */
    attachmentRead?: { maxReads: number; maxChars: number };
    /**
     * 07.16 D-08 (PD-15): the bot's profile lets it act on outside content, so a side-effecting call is claimed on a
     * tainted turn: the taint condition is omitted for this one UPDATE (like `grantApprovalId`) and the audit says
     * `outsideContent: true`. The caps and the session-output condition below still apply.
     */
    outsideContent?: boolean;
    /**
     * 07.16 D-20 (PD-15): once a turn read a Work Zone session's output (`agent_turns.session_output_read`), every
     * other side-effecting call of the turn is refused as `tainted`; prompting and stopping that session are exempt.
     */
    sessionOutputExempt?: boolean;
    /**
     * 07.17.1.1.2 D-13 (PD-08): a task tool (`ocw_task_*`) is outside the per-turn cap of 8: the cap is neither checked
     * nor counted (the plugin bounds each task tool to one call per turn). Only for flags that are not side-effecting,
     * so the taint and session-output conditions never apply to it either; the call is still recorded and audited.
     */
    uncapped?: boolean;
    /**
     * OCW-008 (07.27 D-11): a side-effecting tool whose route enforces its own, stricter per-turn cap under a lock
     * (`ocw_skill_draft`: one per turn, ten a day). The turn's cap of 8 is neither checked nor counted, as the cell's
     * gate already does for it (tool-guard.ts `separatelyCapped`); unlike `uncapped`, the stopped, taint and
     * session-output conditions still apply.
     */
    ownTurnCap?: boolean;
  },
): Promise<ClaimedCall> {
  const { turn, flags } = p;
  const webRead = p.webSearch === true || p.webPage !== undefined;
  const separateBudget = !flags.sideEffecting && (webRead || p.searchCall === true);
  const uncapped = separateBudget || (p.uncapped && !flags.sideEffecting) || p.ownTurnCap === true;
  const legacyWeb = p.web && !separateBudget;
  const taints = flags.untrustedOutput || webRead;
  let reason = p.reason;
  const debit = {
    ordinary: !uncapped && !p.attachmentRead,
    count: p.countCall !== false,
    web: legacyWeb,
    webSearch: !!p.webSearch,
    searchCall: !!p.searchCall,
    ...(p.webPage !== undefined ? { webPage: p.webPage } : {}),
  };
  let parent: AgentTurnRow | null = null;
  if (!reason && turn.privateKind) {
    if (
      turn.privateKind === "helper" &&
      p.cell.privateTurn?.eventId === turn.eventId &&
      !p.attachmentRead &&
      !p.outsideContent
    )
      parent = (await core.guardPrivateTurn?.(tx, turn, p.tool)) ?? null;
    if (!parent) reason = "turn_stopped";
    else if (overSharedBudget(parent, debit)) reason = "cap_reached";
  } else if (!reason && turn.taskId && turn.backgroundScopeHash) await lockToolTask(tx, turn.eventId);
  if (
    p.webPage !== undefined &&
    (!Number.isInteger(p.webPage) || p.webPage < 1 || p.webPage > WEB_PAGES_PER_TURN)
  ) {
    reason ??= "cap_reached";
  }
  if (!reason) {
    const conditions: Array<SQL | undefined> = [
      eq(agentTurns.eventId, turn.eventId),
      // 07.23 (D-09): a stopped turn claims nothing more. In the same conditional UPDATE, so a call racing the person's
      // Stop either lands before it or is refused `turn_stopped` (the stale row a route read is never trusted).
      isNull(agentTurns.stoppedAt),
      ...(p.attachmentRead
        ? [
            lt(agentTurns.attachmentReads, p.attachmentRead.maxReads),
            lt(agentTurns.attachmentChars, p.attachmentRead.maxChars),
          ]
        : uncapped
          ? []
          : [lt(agentTurns.toolCalls, MAX_TOOL_CALLS_PER_TURN)]),
      legacyWeb ? lt(agentTurns.webCalls, MAX_WEB_CALLS_PER_TURN) : undefined,
      p.webSearch ? lt(agentTurns.webSearches, WEB_SEARCHES_PER_TURN) : undefined,
      p.webPage !== undefined ? lte(agentTurns.webPages, WEB_PAGES_PER_TURN - p.webPage) : undefined,
      p.searchCall ? lt(agentTurns.searchCalls, SEARCH_CALLS_PER_TURN) : undefined,
      flags.sideEffecting && !p.grantApprovalId && !p.outsideContent
        ? eq(agentTurns.tainted, false)
        : undefined,
      // D-20: false only after a session read; a person's one-use grant lifts it as it lifts the taint.
      flags.sideEffecting && !p.grantApprovalId && !p.sessionOutputExempt
        ? eq(agentTurns.sessionOutputRead, false)
        : undefined,
    ];
    // Re-read the last conditional claim under the turn lock. Spend before this call's untrusted
    // output changes the source context. Any failed write rolls the entire transaction back.
    const spent = p.grantApprovalId && (await consumeForClaim(tx, conditions, p.prepared, p.grantApprovalId));
    const updated = await tx
      .update(agentTurns)
      .set({
        toolCalls:
          p.countCall === false || uncapped ? sql`${agentTurns.toolCalls}` : sql`${agentTurns.toolCalls} + 1`,
        webCalls: legacyWeb ? sql`${agentTurns.webCalls} + 1` : sql`${agentTurns.webCalls}`,
        // Named only when this call reads outside content: naming it ends `taint_inherited` (ADR-0181).
        ...(taints ? { tainted: true } : {}),
        ...(p.webSearch ? { webSearches: sql`${agentTurns.webSearches} + 1` } : {}),
        ...(p.webPage !== undefined ? { webPages: sql`${agentTurns.webPages} + ${p.webPage}` } : {}),
        ...(p.searchCall ? { searchCalls: sql`${agentTurns.searchCalls} + 1` } : {}),
        ...(p.attachmentRead ? { attachmentReads: sql`${agentTurns.attachmentReads} + 1` } : {}),
      })
      .where(and(...conditions))
      .returning({ eventId: agentTurns.eventId });
    if (updated.length > 0 && parent) await chargeParent(tx, parent, debit);
    if (updated.length > 0 && taints) await taintReturnTurns(tx, turn.eventId);
    if (!!spent !== (!!p.grantApprovalId && updated.length > 0))
      throw conflict("Review changed.", "approval_used");
    if (updated.length === 0) {
      // Nothing updated: say why from a fresh read (only on the denial path).
      const [after] = await tx
        .select({
          tainted: agentTurns.tainted,
          sessionOutputRead: agentTurns.sessionOutputRead,
          stoppedAt: agentTurns.stoppedAt,
        })
        .from(agentTurns)
        .where(eq(agentTurns.eventId, turn.eventId));
      const taintRefused = after?.tainted === true && !p.grantApprovalId && !p.outsideContent;
      const outputRefused = after?.sessionOutputRead === true && !p.grantApprovalId && !p.sessionOutputExempt;
      reason =
        after?.stoppedAt != null
          ? "turn_stopped"
          : flags.sideEffecting && (taintRefused || outputRefused)
            ? "tainted"
            : "cap_reached";
    }
  }

  const [row] = await tx
    .insert(agentToolCalls)
    .values({
      organizationId: turn.organizationId,
      eventId: turn.eventId,
      agentId: turn.agentId,
      userId: turn.userId,
      tool: p.tool,
      sourceKind: p.sourceKind,
      sourceId: p.sourceId,
      target: p.target,
      decision: reason ? "denied" : "allowed",
      reason,
      approvalId: reason ? null : (p.grantApprovalId ?? null),
    })
    .returning({ id: agentToolCalls.id });
  if (!row) throw new Error("agent_tool_calls insert failed");

  await core.audit.record(tx, {
    ...cellAuditBase(p.cell),
    action: "bot.tool_call",
    actorKind: "agent",
    actorId: turn.agentId,
    agentId: turn.agentId,
    userId: turn.userId,
    resourceType: "tool",
    resourceId: p.tool,
    result: reason ? "denied" : "success",
    // Source = the MCP server (id + safe name), plugin or keychain item the tool used; never arguments or results.
    metadata: {
      tool: p.tool,
      sourceKind: p.sourceKind,
      sourceId: p.sourceId,
      target: p.target,
      reason,
      ...p.metadata,
      // Correlate both denied attempts and completed claims without logging the reviewed arguments.
      eventId: turn.eventId,
      ...(p.prepared ? { callId: row.id } : {}),
      ...(!reason && p.grantApprovalId ? { approvalId: p.grantApprovalId, grant: true } : {}),
      ...(p.outsideContent ? { outsideContent: true } : {}),
    },
  });
  return { callId: row.id, allowed: reason === null, reason };
}

/** `agent_chains_budget_check`'s ceiling: a chain never has more hops, so never more return turns in a row. */
const LATE_TAINT_MAX_STEPS = 10;

/**
 * Late taint (07.7 CR-A-01 follow-up; A2A-03, D-09, Pitfall 2): a turn that just read untrusted content hands its taint
 * to every still-running return turn that continues it. A consult is asynchronous: the asking turn keeps running after
 * its call, so the consulted bot may answer (and the return turn be delivered untainted, `deliverConsultReply`'s
 * snapshot) before the asking turn reads outside content. The return turn resumes the same per-thread OpenClaw session,
 * so it is tainted from then on, like its asker. Transitive through the chain (a return turn that asked again and got
 * its own answer back), bounded by the largest hop budget a chain may have (every hop adds at most one return turn).
 * Scoped to the one chain this turn roots or belongs to (unique `root_event_id`, indexed `chain_id`); a finished return
 * turn is left as it was. The server is the authority: every side-effecting call is claimed against `agent_turns.tainted` (this file,
 * the sandbox claim, the memory, board and consult routes), so the cell's local guard needs no new signal.
 */
export async function taintReturnTurns(tx: Tx, eventId: string): Promise<void> {
  await promoteTaskMark(tx, eventId, "tainted");
  await markReturnTurns(tx, eventId, "tainted");
}

/**
 * 07.16 D-20 (code review CR-02): the turn read a Work Zone session's output (`ocw_work_session_read`). The mark is set
 * on the turn and handed, like late taint, to every still-running return turn that continues it: they resume the same
 * per-thread OpenClaw session, which now holds the output. Only `session_output_read` is set (it is not a taint).
 */
export async function markSessionOutputRead(tx: Tx, eventId: string): Promise<void> {
  await promoteTaskMark(tx, eventId, "sessionOutputRead");
  await tx.update(agentTurns).set({ sessionOutputRead: true }).where(eq(agentTurns.eventId, eventId));
  await markReturnTurns(tx, eventId, "session_output_read");
}

/** `taintReturnTurns`' walk, for one of the two carried marks (a fixed column name, never caller text). */
async function markReturnTurns(
  tx: Tx,
  eventId: string,
  mark: "tainted" | "session_output_read",
): Promise<void> {
  const column = sql.raw(mark);
  await tx.execute(sql`
    with recursive chain as (
      select c.id from ${agentChains} c where c.root_event_id = ${eventId}
      union
      select t.chain_id from ${agentTurns} t where t.event_id = ${eventId} and t.chain_id is not null
    ), reach(event_id, n) as (
      select ${eventId}::uuid, 0
      union
      select t.event_id, r.n + 1
        from reach r
        join ${agentChainHops} h
          on h.source_event_id = r.event_id and h.mode = 'consult' and h.chain_id in (select id from chain)
        join ${agentTurns} t on t.returning_hop_id = h.id and t.chain_id = h.chain_id
       where r.n < ${LATE_TAINT_MAX_STEPS}
    )
    update ${agentTurns} t set ${column} = true
      from reach r
     where t.event_id = r.event_id and r.n > 0 and t.${column} = false and t.done_at is null`);
}

/** A call refused before any turn was found (unknown, foreign or no longer live): audited with no human to attribute. */
export async function auditUnknownTurn(
  tx: Tx,
  core: Core,
  p: { cell: CellPrincipal; tool: string; reason: string; metadata?: Record<string, unknown> },
): Promise<string> {
  await core.audit.record(tx, {
    ...cellAuditBase(p.cell),
    action: "bot.tool_call",
    actorKind: "system",
    resourceType: "tool",
    resourceId: p.tool,
    result: "denied",
    metadata: { tool: p.tool, reason: p.reason, ...p.metadata },
  });
  return randomUUID();
}

/**
 * The outcome of an allowed call the API itself carried out (a proxy route), in a second short transaction after the
 * outbound request: the `agent_tool_calls` row gets its status and duration, and `bot.tool_call.completed` is audited
 * with ids, counts and hosts only.
 */
export async function finishToolCall(
  tx: Tx,
  core: Core,
  p: {
    cell: CellPrincipal;
    callId: string;
    status: "ok" | "error" | "blocked";
    durationMs: number;
    metadata: Record<string, unknown>;
  },
): Promise<void> {
  const [call] = await tx
    .update(agentToolCalls)
    .set({
      status: p.status,
      durationMs: Math.max(0, Math.trunc(p.durationMs)),
      // The effect ledger compares this to a later PostgreSQL timestamp.
      // Host clock skew must never decide whether the evidence is valid.
      completedAt: sql`clock_timestamp()`,
    })
    .where(
      and(
        eq(agentToolCalls.id, p.callId),
        eq(agentToolCalls.decision, "allowed"),
        isNull(agentToolCalls.completedAt),
      ),
    )
    .returning();
  if (!call) return;
  await core.audit.record(tx, {
    ...cellAuditBase(p.cell),
    action: "bot.tool_call.completed",
    actorKind: "agent",
    actorId: call.agentId,
    agentId: call.agentId,
    userId: call.userId,
    resourceType: "tool",
    resourceId: call.tool,
    result: p.status === "ok" ? "success" : p.status === "blocked" ? "denied" : "error",
    metadata: { tool: call.tool, status: p.status, durationMs: call.durationMs, ...p.metadata },
  });
}

/**
 * The rule of every agent call (PR #25, 07.2-11): the delivered turn of THIS agent, in the cell's organization (RLS),
 * not stopped (07.23 D-09), whose human still reads the turn's conversation (a thread is read through its channel).
 * Anything else is no live turn: the caller answers 403 `no_trigger`.
 */
export async function liveTurn(
  tx: Tx,
  core: Core,
  p: { eventId: string; agentId: string },
  lock?: "update",
): Promise<AgentTurnRow | null> {
  // Launch, Stop and activity all take the parent task before the turn.
  await lockToolTask(tx, p.eventId);
  const query = tx.select().from(agentTurns).where(eq(agentTurns.eventId, p.eventId));
  const [turn] = lock === "update" ? await query.for("update") : await query;
  if (!turn || turn.agentId !== p.agentId) return null;
  // 07.23 (D-09): a person stopped this turn; it is no longer live for any route (the claim re-checks it race-free).
  if (turn.stoppedAt || turn.privateKind === "review" || (turn.privateKind && turn.doneAt)) return null;
  if (turn.privateKind === "helper" && !(await core.guardPrivateTurn?.(tx, turn))) return null;
  // A thread is read through its channel or DM (single-level threads).
  const [conv] = await tx
    .select({ id: conversations.id, kind: conversations.kind, parent: conversations.parentConversationId })
    .from(conversations)
    .where(eq(conversations.id, turn.conversationId))
    .limit(1);
  if (!conv) return null;
  const judged = conv.kind === "thread" ? conv.parent : conv.id;
  if (!judged) return null;
  // 07.23-09 (D-02): an agent chat's turn is live like the DM's (the owner reads it); what it may use is decided per kind.
  const readable = await createConversationAccess(core).isReadable(tx, turn.userId, judged, {
    kinds: BOT_TURN_KINDS,
  });
  return readable ? turn : null;
}

/** The locked turn still satisfies the exact predicate that the following UPDATE uses. */
export async function consumeForClaim(
  tx: Tx,
  conditions: Array<SQL | undefined>,
  prepared: PreparedApproval | undefined,
  approvalId: string,
) {
  const [canClaim] = await tx
    .select({ id: agentTurns.eventId })
    .from(agentTurns)
    .where(and(...conditions))
    .for("update");
  if (!canClaim) return false;
  const used = await prepared?.consume(tx);
  if (used?.kind !== "grant" || used.approvalId !== approvalId)
    throw conflict("The reviewed action changed.", "approval_used");
  return true;
}
