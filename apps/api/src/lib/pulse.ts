import type { AgentChannelTurnDone, PulseReport, PulseReportRefusal } from "@ocw/contracts";
import type { agentTurns, Tx } from "@ocw/db";

/** ADR-0198: what the Agent Channel asks the module that owns Pulse. Each call runs as the person the wake is for. */
export interface PulsePort {
  /** One `ocw_pulse_report`, its turn already checked and locked. Null = taken; nothing is sent here. */
  report(
    tx: Tx,
    p: { turn: typeof agentTurns.$inferSelect; report: PulseReport },
  ): Promise<PulseReportRefusal | null>;
  /** The cell reported the end of a wake's turn. */
  turnDone(p: {
    organizationId: string;
    userId: string;
    eventId: string;
    outcome: AgentChannelTurnDone["outcome"];
  }): Promise<void>;
}
