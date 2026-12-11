import {
  AgentChannelProfilePropose,
  AgentChannelProfileProposeResponse,
  BUILTIN_TOOLS,
  PROFILE_PROPOSE_FLAGS,
  PROFILE_SENTENCES,
  type ProfileRefusalCode,
} from "@ocw/contracts";
import { agents, agentTurns, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { App, Core } from "../../core";
import { notFound } from "../../lib/errors";
import type { MemoryService } from "../memory";
import { type CellPrincipal, cellOf } from "./auth";
import { type AgentTurnRow, auditUnknownTurn, claimToolCall, liveTurn } from "./claim";

/**
 * Phase 07.26 (D-06, D-07, D-47, D-54; AGS4-01): `POST /agent-channel/v1/profile/propose` (`ocw_profile_propose`), the
 * one way the onboarding interview (and later a person's own bot) proposes the person's `PROFILE.md`: a platform-owned
 * `profile` card the person saves, edits or dismisses; the profile is written only by that card (D-56), through
 * `memory.profile` (`MemoryService.profile`). The body names the turn and the sections (strict: no person, no agent);
 * the person is always the stored turn's human, checked against the agent's own `owner_user_id`.
 *
 * Order (the notices.ts two-transaction shape):
 * - tx0, user-less: the delivered turn in the cell's organization (RLS hides another organization's; else 404
 *   `unknown_turn`, recorded by `auditUnknownTurn`).
 * - tx1, AS the turn's human: the live turn → the tool on the turn, a personal agent, a turn run for its owner and an
 *   agent not turned off (else `profile_not_allowed`, a denied claim) → the turn's taint under its row lock → the claim
 *   (`PROFILE_PROPOSE_FLAGS`; after outside content with `outsideContent`, D-06: the person reads every line before
 *   saving) → `proposeProfile` (never applied here). One transaction.
 *
 * Every refusal answers 200 `{ ok: false, code, sentence }`. Ids and counts only in every record and log line: never a
 * section, the suggested name or the content. 07.26-23 adds the daily cap, the size refusal and the blocked card.
 */

const tags = ["agent-channel"];
const bearer = [{ cellToken: [] as string[] }];
const TOOL = BUILTIN_TOOLS.profilePropose;
const UNKNOWN_TURN = "No delivered turn of this bot has that id";
const UNKNOWN: unique symbol = Symbol("unknown_turn");

type Answer = AgentChannelProfileProposeResponse | typeof UNKNOWN;

const refusal = (code: ProfileRefusalCode): AgentChannelProfileProposeResponse => ({
  ok: false,
  code,
  sentence: PROFILE_SENTENCES[code],
});

export function registerProfileProposeRoutes(scope: App, core: Core, deps: { memory: MemoryService }): void {
  /** A refusal decided before the claim: recorded and audited, the turn not counted. */
  async function refuse(
    tx: Tx,
    p: {
      cell: CellPrincipal;
      turn: AgentTurnRow;
      metadata: Record<string, unknown>;
      code: ProfileRefusalCode;
    },
  ): Promise<AgentChannelProfileProposeResponse> {
    await claimToolCall(tx, core, {
      cell: p.cell,
      turn: p.turn,
      tool: TOOL,
      flags: PROFILE_PROPOSE_FLAGS,
      web: false,
      sourceKind: "builtin",
      sourceId: null,
      target: null,
      reason: p.code,
      metadata: p.metadata,
    });
    return refusal(p.code);
  }

  scope.post(
    "/profile/propose",
    {
      config: { authz: "cell" as const },
      schema: {
        tags,
        security: bearer,
        body: AgentChannelProfilePropose,
        response: { 200: AgentChannelProfileProposeResponse },
      },
    },
    async (req): Promise<AgentChannelProfileProposeResponse> => {
      const body = req.body;
      const cell = cellOf(req);
      // Ids and counts only: never a section or the name.
      const metadata: Record<string, unknown> = {
        eventId: body.eventId,
        sections: Object.values(body.sections).filter((v) => v !== undefined).length,
        suggestsName: body.agentName !== undefined,
      };
      const unknownTurn = async (tx: Tx): Promise<typeof UNKNOWN> => {
        await auditUnknownTurn(tx, core, { cell, tool: TOOL, reason: "unknown_turn", metadata });
        return UNKNOWN;
      };

      // tx0 (no user): the turn and its agent and human.
      const found = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: null },
        async (tx): Promise<typeof UNKNOWN | { agentId: string; userId: string }> => {
          const [turn] = await tx
            .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, body.eventId));
          if (!turn) return unknownTurn(tx);
          return turn;
        },
      );
      if (found === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");

      // tx1, as the turn's human (the owner, once checked: the profile is theirs).
      const out = await core.db.withTenant(
        { organizationId: cell.organizationId, userId: found.userId },
        async (tx): Promise<Answer> => {
          const turn = await liveTurn(tx, core, { eventId: body.eventId, agentId: found.agentId });
          if (!turn) return unknownTurn(tx);
          const base = { cell, turn, metadata };
          if (!turn.tools.includes(TOOL)) return refuse(tx, { ...base, code: "profile_not_allowed" });
          const [agent] = await tx
            .select({
              scope: agents.scope,
              ownerUserId: agents.ownerUserId,
              status: agents.status,
              deletedAt: agents.deletedAt,
            })
            .from(agents)
            .where(eq(agents.id, turn.agentId))
            .limit(1);
          if (!agent || agent.deletedAt !== null) return unknownTurn(tx);
          // D-06: only a personal agent, in a turn its owner started, and not turned off.
          if (
            agent.scope !== "personal" ||
            agent.ownerUserId === null ||
            turn.userId !== agent.ownerUserId ||
            agent.status === "disabled"
          ) {
            return refuse(tx, { ...base, code: "profile_not_allowed" });
          }

          // The turn's taint as it stands, under its row lock (a concurrent call of this turn that read outside content
          // either committed before, and is seen here, or waits until this one commits).
          const [fresh] = await tx
            .select({ tainted: agentTurns.tainted })
            .from(agentTurns)
            .where(eq(agentTurns.eventId, turn.eventId))
            .for("update");
          const tainted = fresh?.tainted === true;
          const claimed = await claimToolCall(tx, core, {
            cell,
            turn,
            tool: TOOL,
            flags: PROFILE_PROPOSE_FLAGS,
            web: false,
            sourceKind: "builtin",
            sourceId: null,
            target: null,
            reason: null,
            metadata,
            // D-06: allowed after outside content (the person reads every line before saving); the audit says so.
            ...(tainted ? { outsideContent: true } : {}),
          });
          if (!claimed.allowed) {
            if (claimed.reason === "turn_stopped") return UNKNOWN;
            return refusal("profile_not_allowed");
          }

          const proposed = await deps.memory.profile.proposeProfile(tx, {
            agentId: turn.agentId,
            ownerUserId: turn.userId,
            eventId: turn.eventId,
            conversationId: turn.conversationId,
            inReplyToMessageId: turn.messageId,
            sections: body.sections,
            agentName: body.agentName ?? null,
            tainted,
          });
          if (!proposed.cardMessageId) throw new Error("profile proposal posted no card");
          req.log.info(
            { agentId: turn.agentId, eventId: turn.eventId, approvalId: proposed.approvalId },
            "profile proposed",
          );
          return { ok: true, messageId: proposed.cardMessageId, approvalId: proposed.approvalId };
        },
      );
      if (out === UNKNOWN) throw notFound(UNKNOWN_TURN, "unknown_turn");
      return out;
    },
  );
}
