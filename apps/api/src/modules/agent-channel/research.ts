import {
  AgentChannelResearchFinish,
  AgentChannelResearchNote,
  AgentChannelResearchPlan,
  AgentChannelResearchResponse,
  AgentChannelResearchStart,
  BOT_TASK_LIMITS,
  BOT_TASK_SENTENCES,
  BUILTIN_TOOLS,
  isAiChatKind,
  quoteNotFoundSentence,
  RESEARCH_REFUSAL_SENTENCES,
  RESEARCH_TOOL_FLAGS,
  TaskGoal,
} from "@ocw/contracts";
import { researchNotes as notes, researchSubquestions as questions, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import type { App, Core } from "../../core";
import { HttpError } from "../../lib/errors";
import type { PermissionService } from "../organization";
import { researchEvidence } from "../web-research";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall } from "./claim";
import { researchBudgetFor } from "./research-budget";
import { deliverResearchReport, reportSources } from "./research-delivery";
import { plannedOnTurn } from "./research-loop";
import { quoteFound } from "./research-quotes";
import { composeResearchReport, InvalidReport } from "./research-report";
import { researchPlan } from "./research-view";
import { turnHumanOf } from "./sandbox";
import { refreshTaskCard } from "./task-card";
import { finishTask, lockTask, startTask } from "./tasks";
import { currentWebTurn } from "./web-turn";

type Operation =
  | { tool: typeof BUILTIN_TOOLS.researchStart; body: AgentChannelResearchStart }
  | { tool: typeof BUILTIN_TOOLS.researchPlan; body: AgentChannelResearchPlan }
  | { tool: typeof BUILTIN_TOOLS.researchNote; body: AgentChannelResearchNote }
  | { tool: typeof BUILTIN_TOOLS.researchFinish; body: AgentChannelResearchFinish };
interface Deps {
  core: Core;
  perms: PermissionService;
}
const denied = (reason: string, message: string) => ({ ok: false as const, reason, message });
const refused = (code: keyof typeof RESEARCH_REFUSAL_SENTENCES) =>
  denied(code, RESEARCH_REFUSAL_SENTENCES[code]);
const accepted = (taskId: string) => ({ ok: true as const, taskId });

async function act(tx: Tx, core: Core, cell: CellPrincipal, turn: AgentTurnRow, op: Operation) {
  const auditBase = cellAuditBase(cell);
  if (op.tool === BUILTIN_TOOLS.researchStart) {
    if (turn.taskId || isAiChatKind(turn.conversationKind) || !turn.tools.includes(BUILTIN_TOOLS.taskStart))
      return refused("not_research_turn");
    const { question, depth } = op.body;
    // Task cards have a 200-code-unit headline. The full, validated question is preserved in the child row.
    const goal = TaskGoal.parse(
      question.slice(0, BOT_TASK_LIMITS.goalChars).replace(/[\uD800-\uDBFF]$/u, ""),
    );
    const started = await startTask(tx, core, { turn, goal, auditBase, research: { question, depth } });
    if (!started.ok) return denied(started.code, BOT_TASK_SENTENCES[started.code]);
    const task = started.task;
    await core.audit.record(tx, {
      ...auditBase,
      action: "research.start",
      actorKind: "agent",
      actorId: turn.agentId,
      agentId: turn.agentId,
      userId: turn.userId,
      resourceType: "bot_task",
      resourceId: task.id,
      result: "success",
      metadata: { taskId: task.id, eventId: turn.eventId, maxTurns: task.maxTurns },
    });
    return accepted(task.id);
  }
  const run = await researchBudgetFor(tx, turn);
  if (run instanceof HttpError) return refused("research_closed");
  if (!run) return refused("not_research_turn");
  const task = await lockTask(tx, run.taskId);
  if (!task || task.startedEventId === turn.eventId) return refused("not_research_turn");
  const taskId = task.id,
    organizationId = task.organizationId;
  switch (op.tool) {
    case BUILTIN_TOOLS.researchPlan: {
      const existing = await researchPlan(tx, task.id);
      const reflecting = run.phase === "reflecting";
      if (
        (!reflecting && (existing.length > 0 || run.phase !== "planning")) ||
        (await plannedOnTurn(tx, task))
      )
        return refused("plan_exists");
      if (existing.length + op.body.subQuestions.length > 10)
        return denied("plan_exists", "The plan can contain at most ten questions.");
      await tx.insert(questions).values(
        op.body.subQuestions.map((text, i) => ({
          taskId,
          organizationId,
          ord: existing.length + i + 1,
          text,
          addedIn: reflecting ? ("reflect" as const) : ("plan" as const),
          state: !reflecting && i < 3 ? ("active" as const) : ("pending" as const),
        })),
      );
      await refreshTaskCard(tx, core, task);
      break;
    }
    case BUILTIN_TOOLS.researchNote: {
      if (!["researching", "reflecting"].includes(run.phase)) return refused("not_research_turn");
      const { subQuestion, sourceId, quote, finding } = op.body;
      const q = (await researchPlan(tx, taskId)).find((q) => q.ord === subQuestion);
      if (!q || q.state === "pending" || q.state === "skipped") return refused("unknown_subquestion");
      const [source] = await researchEvidence(tx, taskId, {
        includeText: true,
        n: Number(sourceId.slice(1)),
      });
      if (!source?.text || !quoteFound(source.text, quote))
        return denied("quote_not_found", quoteNotFoundSentence(sourceId));
      // The task and run are locked. A retried call must not duplicate a finding or consume more
      // room in the partial report. Reserve the per-line label, punctuation and source reference.
      const [recorded] = await tx
        .select({
          duplicate: sql<boolean>`bool_or(${notes.webSourceId} = ${source.id} and ${notes.subQuestionId} = ${q.id} and ${notes.quote} = ${quote} and ${notes.finding} = ${finding})`,
          used: sql<number>`coalesce(sum(length(${notes.quote}) + length(${notes.finding}) + 32), 0)::int`,
        })
        .from(notes)
        .where(and(eq(notes.organizationId, organizationId), eq(notes.taskId, taskId)));
      if (recorded?.duplicate) break;
      const max = AgentChannelResearchFinish.shape.report.maxLength;
      if (max !== null && (recorded?.used ?? 0) + Array.from(quote + finding).length + 32 > max)
        return denied("notes_full", "The recorded findings fill the report. Review the existing notes.");
      await tx.insert(notes).values({
        taskId,
        organizationId,
        subQuestionId: q.id,
        webSourceId: source.id,
        quote,
        finding,
        verified: true,
      });
      await tx
        .update(questions)
        .set({ state: "done" })
        .where(
          and(
            eq(questions.organizationId, organizationId),
            eq(questions.taskId, taskId),
            eq(questions.id, q.id),
          ),
        );
      await refreshTaskCard(tx, core, task);
      break;
    }
    case BUILTIN_TOOLS.researchFinish: {
      if (!["reflecting", "writing"].includes(run.phase) || (await plannedOnTurn(tx, task)))
        return denied("not_research_turn", "Review contradictions and gaps before submitting the report.");
      let report: ReturnType<typeof composeResearchReport>;
      try {
        report = composeResearchReport(op.body.report, await reportSources(tx, taskId, true));
      } catch (err) {
        if (err instanceof InvalidReport) return denied("invalid_report", err.message);
        throw err;
      }
      await deliverResearchReport(tx, core, task, report);
      await finishTask(tx, core, task, {
        turn,
        summary: "Research report delivered.",
        outcome: "done",
        auditBase,
      });
      break;
    }
  }
  return accepted(taskId);
}

export function registerResearchRoutes(app: App, { core, perms }: Deps) {
  const route = { config: { authz: "cell" as const } };
  const schema = {
    tags: ["agent-channel"],
    security: [{ cellToken: [] as string[] }],
    response: { 200: AgentChannelResearchResponse },
  };
  const execute = async (cell: CellPrincipal, op: Operation): Promise<AgentChannelResearchResponse> => {
    const { eventId, agentId } = op.body;
    const tool = op.tool;
    const userId = await turnHumanOf(core, cell, { eventId, agentId, tool });
    const result = await core.db.withTenant({ organizationId: cell.organizationId, userId }, async (tx) => {
      const turn = await currentWebTurn(tx, core, perms, { eventId, agentId, userId, tool });
      if (turn instanceof HttpError) {
        await auditUnknownTurn(tx, core, { cell, tool, reason: turn.code, metadata: { eventId } });
        return turn;
      }
      const reply = await act(tx, core, cell, turn, op);
      const taskId = reply.ok ? reply.taskId : turn.taskId;
      const claim = await claimToolCall(tx, core, {
        cell,
        turn,
        tool,
        flags: RESEARCH_TOOL_FLAGS,
        sourceKind: "builtin",
        sourceId: null,
        target: taskId,
        web: false,
        uncapped: true,
        countCall: false,
        reason: reply.ok ? null : reply.reason,
        metadata: { eventId, taskId },
      });
      if (reply.ok && !claim.allowed) throw new Error("Research claim lost the locked turn");
      return reply.ok ? { ok: true } : { ok: false, message: reply.message };
    });
    if (result instanceof HttpError) throw result;
    return result;
  };
  app.post("/research/start", { ...route, schema: { ...schema, body: AgentChannelResearchStart } }, (req) =>
    execute(cellOf(req), { tool: BUILTIN_TOOLS.researchStart, body: req.body }),
  );
  app.post("/research/plan", { ...route, schema: { ...schema, body: AgentChannelResearchPlan } }, (req) =>
    execute(cellOf(req), { tool: BUILTIN_TOOLS.researchPlan, body: req.body }),
  );
  app.post("/research/note", { ...route, schema: { ...schema, body: AgentChannelResearchNote } }, (req) =>
    execute(cellOf(req), { tool: BUILTIN_TOOLS.researchNote, body: req.body }),
  );
  app.post("/research/finish", { ...route, schema: { ...schema, body: AgentChannelResearchFinish } }, (req) =>
    execute(cellOf(req), { tool: BUILTIN_TOOLS.researchFinish, body: req.body }),
  );
}
