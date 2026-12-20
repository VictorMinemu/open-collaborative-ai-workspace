import { createHash } from "node:crypto";
import {
  type ActivityStep,
  AGENT_CHANNEL_ACTIVITY_PATH,
  activityForTool,
  BROWSER_TOOL_NAMES,
  detectSensitive,
  Id,
  SANDBOX_TOOL_NAMES,
  TurnActivityReport,
} from "@ocw/contracts";
import { agentToolCalls, agentTurns, botTurnActivity, mcpServers, type Tx } from "@ocw/db";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { App, Core } from "../../core";
import { forbidden, notFound } from "../../lib/errors";
import { approvalMessageRouteOf } from "../tool-approval";
import { ensureActivity, maskActivityText, recordStep } from "./activity";
import { cellOf } from "./auth";
import { type AgentTurnRow, liveTurn } from "./claim";
import { isOneHumanDm } from "./memory-files";

const confined: ReadonlySet<string> = new Set([...SANDBOX_TOOL_NAMES, ...BROWSER_TOOL_NAMES]);
const unknown = () => notFound("No delivered turn of this bot has that id", "unknown_turn");
/** The provider may choose its own call id. Only an opaque digest may reach readers. */
export function activityStepId(eventId: string, toolCallId: string) {
  return createHash("sha256").update(eventId).update("\0").update(toolCallId).digest("hex");
}
export function maskReasoning(text: string) {
  let masked = maskActivityText(text);
  for (const span of detectSensitive(masked).spans.reverse())
    masked = masked.slice(0, span.start) + "[hidden]" + masked.slice(span.end);
  return masked.slice(-2000).replace(/^[\uDC00-\uDFFF]/u, "");
}
type CallReport = Exclude<TurnActivityReport, { phase: "reasoning" }>;

/** The connector and HTTP proxies own the authoritative result. They enrich the same opaque step as the
 * cell report, with the name of a catalog tool or an allowed host only. Never an account name or call body. */
export async function proxyActivity(
  tx: Tx,
  core: Core,
  turn: AgentTurnRow,
  p: {
    toolCallId?: string;
    tool: "ocw_connector_call" | "ocw_http_request";
    target?: string;
    outcome: "running" | "ok" | "failed" | "refused" | "waiting_approval";
    durationMs?: number;
    approvalId?: string;
  },
) {
  if (turn.privateKind || !p.toolCallId || !turn.tools.includes(p.tool)) return;
  const id = activityStepId(turn.eventId, p.toolCallId);
  const [row] = await tx
    .select({
      reports: botTurnActivity.reports,
      steps: botTurnActivity.steps,
      running: botTurnActivity.running,
    })
    .from(botTurnActivity)
    .where(eq(botTurnActivity.eventId, turn.eventId));
  if (
    row &&
    (!row.running ||
      row.reports > 200 ||
      (row.steps.length >= 50 && !(row.steps as ActivityStep[]).some((s) => s.id === id)))
  )
    return;
  const target = maskActivityText(p.target ?? activityForTool(p.tool).target).slice(0, 200);
  const route = p.approvalId ? await approvalMessageRouteOf(tx, p.approvalId) : null;
  await recordStep(tx, core, {
    turn,
    inFlight: p.outcome === "running",
    step: {
      id,
      tool: p.tool,
      verb: "called",
      target,
      outcome: { kind: p.outcome, code: null, exitCode: null, durationMs: p.durationMs ?? null },
      signedIn: false,
      contextId: null,
      approvalMessageRoute: route,
      details: null,
    },
  });
}

async function reportedStep(tx: Tx, turn: AgentTurnRow, report: CallReport): Promise<ActivityStep> {
  const [ledger] = report.ledgerCallId
    ? await tx
        .select()
        .from(agentToolCalls)
        .where(
          and(
            eq(agentToolCalls.eventId, turn.eventId),
            eq(agentToolCalls.id, report.ledgerCallId),
            eq(agentToolCalls.agentId, turn.agentId),
            eq(agentToolCalls.tool, report.tool),
          ),
        )
    : [];
  if (report.ledgerCallId && !ledger) throw unknown();
  const label = activityForTool(report.tool);
  if (ledger?.sourceKind === "mcp" && ledger.sourceId) {
    const [server] = await tx
      .select({ name: mcpServers.name })
      .from(mcpServers)
      .where(eq(mcpServers.id, ledger.sourceId));
    if (server) {
      label.verb = "called";
      label.target = maskActivityText(
        server.name + " · " + ledger.tool.split("__").slice(1).join("__"),
      ).slice(0, 200);
    }
  }
  const status = ledger?.status ?? (report.phase === "end" ? report.outcome : null);
  const kind =
    report.phase === "start"
      ? "running"
      : status === "waiting_approval" ||
          ledger?.reason === "approval_required" ||
          ledger?.reason === "approval_pending"
        ? "waiting_approval"
        : ledger?.decision === "denied" || status === "blocked"
          ? "refused"
          : status === "error"
            ? "failed"
            : "ok";
  return {
    id: activityStepId(turn.eventId, report.toolCallId),
    // Keep plugin and provider-supplied names out of the public step.
    tool: label.verb === "used_tool" || report.tool.length > 64 ? "tool" : report.tool,
    ...label,
    outcome: {
      kind,
      code: null,
      exitCode: null,
      durationMs: report.phase === "end" ? (ledger?.durationMs ?? report.durationMs) : null,
    },
    signedIn: false,
    contextId: null,
    approvalMessageRoute: null,
    details: null,
  };
}

export function registerActivityRoute(scope: App, core: Core) {
  scope.post(
    AGENT_CHANNEL_ACTIVITY_PATH,
    {
      config: { authz: "cell" },
      schema: {
        tags: ["agent-channel"],
        security: [{ cellToken: [] }],
        params: z.strictObject({ eventId: Id }),
        body: TurnActivityReport,
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req) => {
      const { organizationId } = cellOf(req);
      const { eventId } = req.params;
      const report = req.body;
      const [actor] = await core.db.withTenant({ organizationId }, (tx) =>
        tx
          .select({ userId: agentTurns.userId })
          .from(agentTurns)
          .where(and(eq(agentTurns.eventId, eventId), eq(agentTurns.agentId, report.agentId))),
      );
      if (!actor) throw unknown();
      await core.db.withTenant({ organizationId, userId: actor.userId }, async (tx) => {
        // Serialize with Stop, replies and other reports before rechecking the turn and its audience.
        const turn = await liveTurn(tx, core, { eventId, agentId: report.agentId }, "update");
        if (!turn || turn.doneAt || turn.replyMessageId) throw unknown();
        if (report.phase === "reasoning") {
          if (!(await isOneHumanDm(tx, turn.conversationId, turn.userId))) return;
        } else {
          if (!turn.tools.includes(report.tool))
            throw forbidden("That tool is unavailable on this turn", "not_in_turn");
          if (confined.has(report.tool)) return;
        }
        await ensureActivity(tx, turn);
        const [row] = await tx
          .update(botTurnActivity)
          .set({ reports: sql`least(201,${botTurnActivity.reports}+1)` })
          .where(eq(botTurnActivity.eventId, eventId))
          .returning();
        if (!row?.running) return;
        if (row.reports > 200) {
          if (report.phase === "start")
            await tx
              .update(botTurnActivity)
              .set({ more: sql`${botTurnActivity.more}+1` })
              .where(eq(botTurnActivity.eventId, eventId));
          return;
        }
        if (report.phase === "reasoning") {
          const reasoningText = maskReasoning([row.reasoningText, report.text].filter(Boolean).join("\n"));
          await tx
            .update(botTurnActivity)
            .set({
              reasoningText,
              reasoningMs: report.durationMs ?? Math.max(0, Date.now() - Date.parse(turn.createdAt)),
            })
            .where(eq(botTurnActivity.eventId, eventId));
          return;
        }
        const step = await reportedStep(tx, turn, report);
        const previous = (row.steps as ActivityStep[]).find((s) => s.id === step.id);
        if (previous && (report.phase === "start" || previous.outcome.kind !== "running")) return;
        if (previous && previous.tool === step.tool && previous.verb === "called")
          step.target = previous.target;
        if (report.phase === "end" && !previous && row.steps.length >= 50) return;
        await recordStep(tx, core, { turn, step, inFlight: report.phase === "start" });
      });
      return { ok: true as const };
    },
  );
}
