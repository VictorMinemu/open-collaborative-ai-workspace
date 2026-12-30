import {
  AgentChannelPulseReport,
  AgentChannelPulseReportResponse,
  BUILTIN_TOOLS,
  PULSE_REPORT_FLAGS,
  PULSE_REPORT_SENTENCES,
  type PulseReportRefusal,
} from "@ocw/contracts";
import { agentTurns, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";

/**
 * ADR-0198: `POST /agent-channel/v1/pulse-reports` (`ocw_pulse_report`), the one way a wake of Pulse speaks. The body
 * names the turn and what it wants to say; the wake, its person and its chat come from the stored turn. Accepting it
 * sends nothing: the module that owns Pulse checks the message afterwards. It has its own cap (one accepted report), so
 * a wake that used all its reads can still end, and it is allowed after outside content, whose mark its words keep.
 * Records and logs carry ids and counts only.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.pulseReport;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";

const refusal = (code: PulseReportRefusal): AgentChannelPulseReportResponse => ({
  ok: false,
  code,
  sentence: PULSE_REPORT_SENTENCES[code],
});

export function registerPulseReportRoute(scope: App, core: Core): void {
  const claim = (
    tx: Tx,
    p: {
      cell: CellPrincipal;
      turn: AgentTurnRow;
      metadata: Record<string, unknown>;
      reason: PulseReportRefusal | null;
    },
  ) =>
    claimToolCall(tx, core, {
      ...p,
      target: p.turn.originRef,
      tool: TOOL,
      flags: PULSE_REPORT_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      ownTurnCap: true,
      ...(p.turn.tainted ? { outsideContent: true } : {}),
    });

  scope.post(
    "/pulse-reports",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelPulseReport,
        response: { 200: AgentChannelPulseReportResponse },
      },
    },
    async (req): Promise<AgentChannelPulseReportResponse> => {
      const { eventId, agentId, ...report } = req.body;
      const cell = cellOf(req);
      const metadata = {
        eventId,
        speaks: report.message !== null,
        about: report.about.length,
        matters: report.matters.length,
      };
      const unknownTurn = async (tx: Tx) => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "unknown_turn", metadata });
        return null;
      };

      const userId = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx) => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, eventId));
          return turn?.agentId === agentId ? turn.userId : unknownTurn(tx);
        },
      );
      if (!userId) throw notFound(UNKNOWN_TURN, "unknown_turn");

      const out = await core.db.withTenant({ organizationId: cell.organizationId, userId }, async (tx) => {
        const turn = await liveTurn(tx, core, { eventId, agentId }, "update");
        if (!turn) return unknownTurn(tx);
        const refuse = async (reason: PulseReportRefusal) => {
          await claim(tx, { cell, turn, metadata, reason });
          return refusal(reason);
        };
        if (!core.pulse || !turn.tools.includes(TOOL)) return refuse("not_in_turn");
        const refused = await core.pulse.report(tx, { turn, report });
        if (refused) return refuse(refused);
        const claimed = await claim(tx, { cell, turn, metadata, reason: null });
        // The wake took it, so the ledger must too: otherwise nothing of this report stays.
        if (!claimed.allowed) throw new Error("a pulse report was not claimed");
        return { ok: true as const };
      });
      if (!out) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}
