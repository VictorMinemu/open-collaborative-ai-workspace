import type {
  AgentChannelTurnDone,
  TeammateToolInput,
  TeammateToolResult,
  TurnPersonRequest,
} from "@ocw/contracts";
import type { agentTurns, Tx } from "@ocw/db";

type Turn = typeof agentTurns.$inferSelect;

/**
 * ADR-0151: what the Agent Channel asks the module that owns the requests between people. Every call runs in the
 * transaction of the person the turn belongs to: the rows are invisible to anybody else.
 */
export interface PersonRequestPort {
  /** One `ocw_teammate` call, already claimed. */
  call(tx: Tx, p: { turn: Turn; call: TeammateToolInput }): Promise<TeammateToolResult>;
  /** Whether a request of a colleague these texts name also waits for this person's word (ADR-0150's answers). */
  waits(tx: Tx, texts: readonly string[]): Promise<boolean>;
  /** The request a run turn is about, or null when that run is no longer the live one. */
  block(
    tx: Tx,
    p: { requestId: string; eventId: string; agentId: string },
  ): Promise<TurnPersonRequest | null>;
  /** The next run of a request whose approval was decided: its event id, or null when the request is closed. */
  resume(tx: Tx, requestId: string): Promise<string | null>;
  /** The person who asked, for the run turn's audience. Null = nobody may be served. */
  sender(tx: Tx, requestId: string): Promise<string | null>;
  /**
   * Whether this run may still reach the web (no `accountId`) or read this account by itself. Once it used an account
   * only its owner has, any address, query or tool argument could carry what it read: only that same account stays open.
   */
  mayReach(tx: Tx, p: { requestId: string; accountId?: string | null }): Promise<boolean>;
  /** The run is about to use this connected service (null account = one the service needs none for). */
  usesAccount(tx: Tx, p: { requestId: string; serverId: string; accountId: string | null }): Promise<void>;
  /** The cell reported the end of a run turn. */
  runDone(p: {
    organizationId: string;
    userId: string;
    requestId: string;
    eventId: string;
    outcome: AgentChannelTurnDone["outcome"];
  }): Promise<void>;
}
