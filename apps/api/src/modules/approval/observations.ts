import {
  APPROVAL_ACTION_LABELS,
  type ApprovalActionType,
  type ApprovalCounts,
  type ApprovalGroup,
  type ApprovalReliability,
  type ApprovalStatistics,
  type ShadowReason,
  TOOL_CALL_KIND,
} from "@ocw/contracts";
import {
  agents,
  agentToolCalls,
  agentTurns,
  approvalRequests,
  messageReactions,
  messages,
  type Tx,
  toolCallApprovals,
  workApprovals,
  workPrompts,
  workSessions,
} from "@ocw/db";
import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { actionTypeFor } from "../../lib/approval-actions";
import {
  eligibleForSuggestion,
  evaluateReliability,
  type ReliabilityCase,
  shadowDaysLeft,
  shadowDecision,
} from "./reliability";

type Observation = ReliabilityCase & {
  positive: boolean;
  predicted: boolean;
  held: boolean;
  source: string;
  action: ApprovalActionType;
  tool: string;
  bot: string;
  botKey: string;
};
type Selection = { userId?: string; agentId?: string; tool?: string };
const time = (s: string) => new Date(s).getTime();

function actionOf(kind: string, tool: string | null): ApprovalActionType {
  if (tool) return actionTypeFor(tool);
  if (kind.startsWith("memory.")) return "memory";
  if (kind.startsWith("work_zone.") || kind === "work_connector.call") return "work_zone";
  if (kind === "connector.add" || kind === "skill.publish") return "permission";
  if (kind.startsWith("hr.")) return "payment";
  if (kind === "skill.save" || kind === "automation.create") return "write";
  return "other";
}

/** Only a user's actual thumb on the card or its resulting bot reply can affect the case. A
 * reaction removal, message deletion or bot reaction never leaves an extra historical vote. */
function reacted(emoji: "👍" | "👎") {
  return sql<boolean>`exists (
    select 1 from ${messageReactions} r join ${messages} m on m.id=r.message_id
    where r.message_id in (${approvalRequests.cardMessageId},${agentTurns.replyMessageId})
      and r.emoji=${emoji} and r.member_kind='user' and r.member_id=${approvalRequests.requestedForUserId}
      and m.deleted_at is null and m.author_kind='agent' and m.author_id=${approvalRequests.requestedByAgentId}
  )`;
}

function scope(s: Selection) {
  return and(
    s.userId ? eq(approvalRequests.requestedForUserId, s.userId) : undefined,
    s.agentId ? eq(approvalRequests.requestedByAgentId, s.agentId) : undefined,
  );
}

/** One row per decision. No arguments, transcripts, names of people, URLs or session titles.
 * An unused or in-flight approval remains unknown, and cannot inflate the success count. */
async function observations(tx: Tx, s: Selection): Promise<Observation[]> {
  const used = tx
    .selectDistinctOn([agentToolCalls.approvalId], {
      id: agentToolCalls.approvalId,
      eventId: agentToolCalls.eventId,
      status: agentToolCalls.status,
    })
    .from(agentToolCalls)
    .where(
      and(
        isNotNull(agentToolCalls.approvalId),
        eq(agentToolCalls.decision, "allowed"),
        s.userId ? eq(agentToolCalls.userId, s.userId) : undefined,
        s.agentId ? eq(agentToolCalls.agentId, s.agentId) : undefined,
        s.tool ? eq(agentToolCalls.tool, s.tool) : undefined,
      ),
    )
    .orderBy(agentToolCalls.approvalId, desc(agentToolCalls.createdAt))
    .as("used");
  const query = tx
    .select({
      id: approvalRequests.id,
      kind: approvalRequests.kind,
      agentId: agents.id,
      agentScope: agents.scope,
      teamName: sql<string | null>`case when ${agents.scope}='team' then ${agents.name} end`,
      tool: toolCallApprovals.tool,
      decidedBy: approvalRequests.decidedBy,
      createdAt: approvalRequests.createdAt,
      at: approvalRequests.decidedAt,
      status: approvalRequests.status,
      call: used.status,
      edited: approvalRequests.reportedEditedAt,
      undo: approvalRequests.undoneAt,
      predicted: approvalRequests.shadowReason,
      positive: reacted("👍"),
      negative: reacted("👎"),
    })
    .from(approvalRequests)
    .leftJoin(agents, eq(agents.id, approvalRequests.requestedByAgentId))
    .leftJoin(
      toolCallApprovals,
      and(eq(approvalRequests.kind, TOOL_CALL_KIND), eq(toolCallApprovals.id, approvalRequests.resourceId)),
    )
    .leftJoin(used, eq(used.id, approvalRequests.id))
    .leftJoin(agentTurns, eq(agentTurns.eventId, used.eventId))
    .where(
      and(
        scope(s),
        s.userId ? or(eq(agents.scope, "team"), eq(agents.ownerUserId, s.userId)) : undefined,
        s.tool ? eq(toolCallApprovals.tool, s.tool) : undefined,
        isNotNull(approvalRequests.decidedAt),
        isNotNull(approvalRequests.decidedBy),
        inArray(approvalRequests.status, ["approved", "applied", "denied", "failed"]),
      ),
    )
    .orderBy(desc(approvalRequests.decidedAt), desc(approvalRequests.id));
  const rows = await (s.tool ? query.limit(20) : query);
  return rows.flatMap<Observation>((r) => {
    if (!r.at || !r.decidedBy) return [];
    const action = actionOf(r.kind, r.tool);
    const approved = r.status !== "denied";
    const failed = r.status === "failed" || r.call === "error" || r.call === "blocked";
    const ok = r.status === "applied" && (r.kind !== TOOL_CALL_KIND || r.call === "ok");
    // A personal bot's name can identify its owner, even in an otherwise anonymous breakdown.
    const privateBot = r.agentScope === "personal";
    return [
      {
        action,
        tool: r.tool ?? r.kind,
        bot: privateBot ? "Personal agents" : r.teamName?.slice(0, 200) || "Other agents",
        botKey: privateBot ? "personal" : (r.agentId ?? "other"),
        at: time(r.at),
        approverId: r.decidedBy,
        decisionMs: Math.max(0, time(r.at) - time(r.createdAt)),
        approved,
        edited: !!r.edited,
        execution: failed ? "error" : ok ? "ok" : "unknown",
        positive: r.positive,
        negative: r.negative,
        undone: !!r.undo,
        external: ["send", "share", "publish"].includes(action),
        predicted: r.predicted === "eligible",
        held: r.predicted === "incidents" || r.predicted === "external_feedback",
        source: JSON.stringify([r.agentId, r.tool]),
      },
    ];
  });
}

async function daysLeft(tx: Tx, s: Selection) {
  const [first] = await tx
    .select({ at: sql<string | null>`min(${approvalRequests.createdAt})` })
    .from(approvalRequests)
    .where(and(scope(s), isNotNull(approvalRequests.shadowReason)));
  return first?.at ? shadowDaysLeft(time(first.at), Date.now()) : 14;
}

/** Observation only. The request and its decision path are identical on both sides of day 14. */
export async function predictApproval(
  tx: Tx,
  s: Required<Selection>,
  blocked: boolean,
): Promise<ShadowReason> {
  if (blocked) return "excluded";
  // Human review stays required after the incident rolls out of the most recent twenty.
  // ADR-0067 has no operation to lift this hold, even after day 14.
  const [hold] = await tx
    .select({ reason: approvalRequests.shadowReason })
    .from(approvalRequests)
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        scope(s),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        eq(toolCallApprovals.tool, s.tool),
        inArray(approvalRequests.shadowReason, ["external_feedback", "incidents"]),
      ),
    )
    .orderBy(desc(approvalRequests.createdAt))
    .limit(1);
  if (hold?.reason) return hold.reason;
  // The window of twenty applies only to execution failures. A late report on an older
  // external send is still material. Read one matching id, never the message or arguments.
  if (["send", "share", "publish"].includes(actionTypeFor(s.tool))) {
    const [feedback] = await tx
      .select({ id: approvalRequests.id })
      .from(approvalRequests)
      .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
      .leftJoin(
        agentToolCalls,
        and(eq(agentToolCalls.approvalId, approvalRequests.id), eq(agentToolCalls.decision, "allowed")),
      )
      .leftJoin(agentTurns, eq(agentTurns.eventId, agentToolCalls.eventId))
      .where(
        and(
          scope(s),
          eq(approvalRequests.kind, TOOL_CALL_KIND),
          eq(toolCallApprovals.tool, s.tool),
          inArray(approvalRequests.status, ["approved", "applied", "failed"]),
          or(isNotNull(approvalRequests.undoneAt), reacted("👎")),
        ),
      )
      .limit(1);
    if (feedback) return "external_feedback";
  }
  const now = Date.now();
  const recent = await observations(tx, s);
  return shadowDecision({ now, since: now, blocked: false, recent }).reason;
}

type Measured = Pick<
  Observation,
  "approved" | "edited" | "execution" | "undone" | "positive" | "negative" | "decisionMs" | "predicted"
>;
function counts(rows: readonly Measured[]): ApprovalCounts {
  const approved = rows.filter((r) => r.approved);
  return {
    approved: approved.length,
    rejected: rows.length - approved.length,
    edited: rows.filter((r) => r.edited).length,
    failed: approved.filter((r) => r.execution === "error").length,
    undone: rows.filter((r) => r.undone).length,
    positive: rows.filter((r) => r.positive).length,
    negative: rows.filter((r) => r.negative).length,
    predicted: rows.filter((r) => r.predicted).length,
    averageDecisionMs: Math.round(rows.reduce((sum, r) => sum + r.decisionMs, 0) / Math.max(1, rows.length)),
  };
}

export async function ownerReliability(
  tx: Tx,
  s: { userId: string; agentId?: string },
): Promise<ApprovalReliability> {
  const rows = await observations(tx, s);
  // A hold may have been recorded on an undecided or subsequently expired request.
  // Keep those reasons without counting the request as a decision or exposing tool names.
  const holds = await tx
    .selectDistinct({ tool: toolCallApprovals.tool, reason: approvalRequests.shadowReason })
    .from(approvalRequests)
    .innerJoin(agents, eq(agents.id, approvalRequests.requestedByAgentId))
    .innerJoin(toolCallApprovals, eq(toolCallApprovals.id, approvalRequests.resourceId))
    .where(
      and(
        scope(s),
        eq(approvalRequests.kind, TOOL_CALL_KIND),
        or(eq(agents.scope, "team"), eq(agents.ownerUserId, s.userId)),
        inArray(approvalRequests.shadowReason, ["incidents", "external_feedback"]),
      ),
    );
  const held = Map.groupBy(holds, (row) => actionTypeFor(row.tool));
  const now = Date.now();
  const items = Array.from(
    Map.groupBy(rows, (r) => r.action),
    ([action, group]) => {
      const { lowerBound, recommend, cases, good } = evaluateReliability(group, now);
      const candidate = eligibleForSuggestion(group);
      const recorded = held.get(action) ?? [];
      const advisoryReason =
        recorded.some((r) => r.reason === "external_feedback") ||
        group.some((r) => r.external && (r.negative || r.undone))
          ? ("external_feedback" as const)
          : recorded.length ||
              Array.from(Map.groupBy(group, (r) => r.source).values()).some(
                (recent) =>
                  recent.slice(0, 20).filter((r) => r.approved && r.execution === "error").length >= 2,
              )
            ? ("incidents" as const)
            : undefined;
      return {
        action,
        ...counts(group),
        cases,
        good,
        lowerBound,
        recommend: recommend && candidate && !advisoryReason,
        ...(advisoryReason ? { advisoryReason } : {}),
      };
    },
  );
  return { items, daysLeft: await daysLeft(tx, s) };
}

/** Work Zone approvals remain subject to the viewer's session RLS. Only the fixed runtime label
 * and final state of the associated prompt are used. A whole-prompt failure is a follow-up failure. */
async function workZone(tx: Tx) {
  const rows = await tx
    .select({
      runtime: workSessions.runtime,
      status: workApprovals.status,
      createdAt: workApprovals.createdAt,
      decidedAt: workApprovals.decidedAt,
      prompt: workPrompts.status,
    })
    .from(workApprovals)
    .innerJoin(workSessions, eq(workSessions.id, workApprovals.workSessionId))
    .leftJoin(
      workPrompts,
      and(eq(workPrompts.id, workApprovals.promptId), eq(workPrompts.workSessionId, workSessions.id)),
    )
    .where(
      and(
        inArray(workApprovals.status, ["approved", "denied"]),
        isNotNull(workApprovals.decidedAt),
        isNotNull(workApprovals.decidedBy),
      ),
    );
  return rows.map((r) => ({
    label: r.runtime === "codex" ? "Codex" : "Claude Code",
    approved: r.status === "approved",
    edited: false,
    positive: false,
    negative: false,
    undone: false,
    predicted: false,
    decisionMs: Math.max(0, time(r.decidedAt ?? r.createdAt) - time(r.createdAt)),
    execution:
      r.prompt === "failed"
        ? ("error" as const)
        : r.prompt === "completed"
          ? ("ok" as const)
          : ("unknown" as const),
  }));
}

export async function approvalStatistics(tx: Tx): Promise<ApprovalStatistics> {
  const rows = await observations(tx, {});
  const items: ApprovalStatistics["items"] = [];
  function add(group: ApprovalGroup, label: string, values: Measured[], agentId?: string) {
    items.push({ group, label, ...counts(values), ...(agentId ? { agentId } : {}) });
  }
  for (const [action, values] of Map.groupBy(rows, (r) => r.action))
    add("action", APPROVAL_ACTION_LABELS[action], values);
  for (const [tool, values] of Map.groupBy(rows, (r) => r.tool)) add("tool", tool.slice(0, 200), values);
  for (const [key, values] of Map.groupBy(rows, (r) => r.botKey))
    add(
      "bot",
      values[0]?.bot ?? "Other agents",
      values,
      key === "personal" || key === "other" ? undefined : key,
    );
  for (const [label, values] of Map.groupBy(await workZone(tx), (r) => r.label))
    add("work_zone", label, values);
  return { items, daysLeft: await daysLeft(tx, {}) };
}
