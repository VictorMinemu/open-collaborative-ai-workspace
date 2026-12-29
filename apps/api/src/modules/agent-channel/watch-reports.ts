import {
  AgentChannelWatchReport,
  AgentChannelWatchReportResponse,
  BUILTIN_TOOLS,
  WATCH_REPORT_FLAGS,
  WATCH_REPORT_SENTENCES,
  type WatchReportRefusal,
} from "@ocw/contracts";
import { agents, agentTurns, automationRuns, automations, type Tx } from "@ocw/db";
import { and, eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import type { AutomationWatches } from "../automation";
import { type CellPrincipal, cellOf } from "./auth";
import { lockRunAndAutomation } from "./automation-runs";
import { type AgentTurnRow, auditUnknownTurn, cellAuditBase, claimToolCall, liveTurn } from "./claim";

/**
 * ADR-0157: `POST /agent-channel/v1/watch-reports` (`ocw_watch_report`), the one way a watch's check speaks. The body
 * names the turn, the agent and what it found (strict: no person, chat or automation can be expressed); the run, its
 * watch and its owner come from the stored turn. One report per run. The two transactions of `conversations-open.ts`:
 * the turn without a user, then everything as the run's person under the run's and the automation's locks. The call has
 * its own cap (one accepted report), so a check that used its eight reads can still say what it found, and it is
 * allowed after outside content: a watch exists to read it, and its words reach only its owner as inert text.
 * Records and logs carry ids and counts only.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.watchReport;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");
type Answer = AgentChannelWatchReportResponse | typeof UNKNOWN;

const refusal = (code: WatchReportRefusal): AgentChannelWatchReportResponse => ({
  ok: false,
  code,
  sentence: WATCH_REPORT_SENTENCES[code],
});

export function registerWatchReportRoute(scope: App, core: Core, watches: AutomationWatches): void {
  const claim = (
    tx: Tx,
    p: {
      cell: CellPrincipal;
      turn: AgentTurnRow;
      target: string | null;
      metadata: Record<string, unknown>;
      reason: WatchReportRefusal | null;
    },
  ) =>
    claimToolCall(tx, core, {
      ...p,
      tool: TOOL,
      flags: WATCH_REPORT_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      ownTurnCap: true,
      ...(p.turn.tainted ? { outsideContent: true } : {}),
    });

  scope.post(
    "/watch-reports",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelWatchReport,
        response: { 200: AgentChannelWatchReportResponse },
      },
    },
    async (req): Promise<AgentChannelWatchReportResponse> => {
      const { body } = req;
      const cell = cellOf(req);
      const metadata: Record<string, unknown> = { eventId: body.eventId, items: body.items.length };
      const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "unknown_turn", metadata });
        return UNKNOWN;
      };

      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<typeof UNKNOWN | { userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn || turn.agentId !== body.agentId) return unknownTurn(tx);
          return { userId: turn.userId };
        },
      );
      if (found === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");

      const out = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: found.userId },
        async (tx): Promise<Answer> => {
          const [ran] = await tx
            .select({ id: automationRuns.id })
            .from(automationRuns)
            .where(eq(automationRuns.agentEventId, body.eventId))
            .limit(1);
          // Before the turn's own lock: the run, then its automation, the order of every writer of both rows.
          if (ran) await lockRunAndAutomation(tx, ran.id);
          const turn = await liveTurn(tx, core, body, "update");
          if (!turn) return unknownTurn(tx);
          const refuse = async (code: WatchReportRefusal, target: string | null = null) => {
            await claim(tx, { cell, turn, target, metadata, reason: code });
            return refusal(code);
          };
          if (!turn.tools.includes(TOOL)) return refuse("not_in_turn");
          const [run] = await tx
            .select({
              id: automationRuns.id,
              runStatus: automationRuns.status,
              automationId: automations.id,
              agentStatus: agents.status,
            })
            .from(automationRuns)
            .innerJoin(automations, eq(automations.id, automationRuns.automationId))
            .innerJoin(agents, eq(agents.id, automations.agentId))
            .where(
              and(
                eq(automationRuns.agentEventId, turn.eventId),
                eq(automations.agentId, turn.agentId),
                eq(automations.runAsUserId, turn.userId),
                eq(agents.ownerUserId, turn.userId),
              ),
            )
            .limit(1);
          if (!run) return refuse("not_in_turn");
          if (run.agentStatus === "disabled") return refuse("agent_off", run.automationId);
          if (run.runStatus !== "delivered") return refuse("already_reported", run.automationId);
          const claimed = await claim(tx, {
            cell,
            turn,
            target: run.automationId,
            metadata: { ...metadata, automationId: run.automationId, runId: run.id },
            reason: null,
          });
          if (!claimed.allowed) return refusal("not_in_turn");
          const settled = await watches.report(tx, {
            auditBase: cellAuditBase(cell),
            turn,
            runId: run.id,
            report: body,
          });
          // The run is locked and was waiting for this report, so it always takes one; nothing may stay otherwise.
          if (!settled) throw new Error("a delivered watch run refused its report");
          return { ok: true, ...settled };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}
