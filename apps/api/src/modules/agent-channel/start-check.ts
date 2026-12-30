import { agentTurns, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import type { StartJudge } from "../ai-chat";
import {
  earlierStartAnswer,
  type PreparedStartCheck,
  type StartChecked,
  startInputDigest,
} from "../approval";
import type { CellPrincipal } from "./auth";
import { type AgentTurnRow, cellAuditBase, liveTurn } from "./claim";

/**
 * ADR-0181: asks the separate model before a call that could start a Work Zone session (ADR-0202: or send a
 * WhatsApp) is claimed, because no transaction may stay open while a model answers. Nothing here decides: the call's own transaction proves everything
 * again and takes the answer only for the same message, action and input. Null = nothing to ask, or no such turn.
 *
 * ADR-0202: for a send (`kept`), one answer per message and action, kept in the audit this writes: a no stays a no on
 * every retry, on a twin card and after a restart, and a second ask after a clear one, or past the message's limits, is
 * `repeated` without asking (only the card decides). An ask without a usable answer settles nothing. Work Zone starts
 * ask as ADR-0181 has them.
 */
export async function checkStart(
  core: Core,
  judge: StartJudge | undefined,
  p: {
    cell: CellPrincipal;
    body: { eventId: string; agentId: string };
    tool: string;
    /** ADR-0202: the audit action (a WhatsApp send has its own). */
    audit?: "work_zone.start_checked" | "whatsapp.send_checked";
  },
  prepare: (tx: Tx, turn: AgentTurnRow) => Promise<PreparedStartCheck | null>,
): Promise<StartChecked | null> {
  const { cell, body, tool } = p;
  const { organizationId } = cell;
  const userId = await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [turn] = await tx
      .select({ agentId: agentTurns.agentId, userId: agentTurns.userId })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, body.eventId));
    return turn?.agentId === body.agentId ? turn.userId : null;
  });
  if (!userId) return null;
  const prepared = await core.db.withTenant({ organizationId, userId }, async (tx) => {
    const turn = await liveTurn(tx, core, body);
    return turn && turn.userId === userId && turn.tools.includes(tool) ? prepare(tx, turn) : null;
  });
  if (!prepared) return null;
  const { messageId, actionHash, input } = prepared;
  const earlier = prepared.kept
    ? await core.db.withTenant({ organizationId, userId }, (tx) =>
        earlierStartAnswer(tx, messageId, actionHash),
      )
    : null;
  const reasons =
    earlier ??
    (judge
      ? await judge({ organizationId, userId, messageId, actionHash, input })
      : (["unchecked"] as const));
  // Ids, the answer and its reason codes only: never the words, the order or a name.
  await core.db.withTenant({ organizationId, userId }, (tx) =>
    core.audit.record(tx, {
      ...cellAuditBase(cell),
      action: p.audit ?? "work_zone.start_checked",
      actorKind: "agent",
      actorId: body.agentId,
      agentId: body.agentId,
      userId,
      resourceType: "agent",
      resourceId: body.agentId,
      result: reasons.length === 0 ? "success" : "denied",
      metadata: {
        eventId: body.eventId,
        messageId,
        actionHash,
        verdict:
          reasons.length === 0
            ? "clear"
            : reasons.includes("repeated")
              ? "repeated"
              : reasons.includes("unchecked")
                ? "unchecked"
                : "unclear",
        reasons,
      },
    }),
  );
  return { messageId, actionHash, inputSha256: input ? startInputDigest(input) : "", reasons };
}
