import type {
  AgentChannelPulse,
  AgentChannelPulseResponse,
  AgentChannelTurnDone,
  PulseReport,
  PulseReportRefusal,
} from "@ocw/contracts";
import type { agentTurns, Tx } from "@ocw/db";

/** ADR-0198: what the Agent Channel asks the module that owns Pulse. Each call runs as the person. */
export interface PulseWakePort {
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

export interface PulseTalkPort {
  /** The Pulse of the person this transaction runs as, also when they stopped it. Null: they have none here. */
  mine(tx: Tx): Promise<{ conversationId: string | null } | null>;
  /** One `ocw_pulse`, its turn already checked. */
  own(tx: Tx, input: AgentChannelPulse): Promise<AgentChannelPulseResponse>;
}

export type PulsePort = PulseWakePort & PulseTalkPort;
