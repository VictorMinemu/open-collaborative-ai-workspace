import { agentTurns, conversationMembers, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import type { Core } from "../../core";
import { liveTurn } from "./claim";
import { isOneHumanDm } from "./memory-files";

/** Re-evaluate the entire audience whenever a folder operation crosses a boundary. */
export async function folderTurn(
  tx: Tx,
  core: Core,
  p: { eventId: string; agentId: string; ownerId: string; kind: "read" | "write" | "review" },
  lock = false,
) {
  if (lock)
    await tx
      .select({ id: agentTurns.eventId })
      .from(agentTurns)
      .where(eq(agentTurns.eventId, p.eventId))
      .for("update");
  const turn = await liveTurn(tx, core, p);
  if (
    !turn ||
    turn.userId !== p.ownerId ||
    !turn.tools.includes("ocw_local_folder") ||
    !["mention", "reply_mode", "question_answer"].includes(turn.originKind) ||
    turn.chainDepth ||
    turn.answeringHopId ||
    turn.returningHopId ||
    turn.taskId ||
    (p.kind !== "review" && turn.doneAt) ||
    (p.kind !== "read" && (turn.tainted || turn.sessionOutputRead)) ||
    !(await folderAudience(tx, turn.conversationId, p.ownerId, p.agentId))
  )
    return null;
  return turn;
}
export async function folderAudience(tx: Tx, conversationId: string, ownerId: string, agentId: string) {
  if (!(await isOneHumanDm(tx, conversationId, ownerId))) return false;
  const members = await tx
    .select({ kind: conversationMembers.memberKind, id: conversationMembers.memberId })
    .from(conversationMembers)
    .where(eq(conversationMembers.conversationId, conversationId))
    .limit(3);
  return members.length === 2 && members.some((m) => m.kind === "agent" && m.id === agentId);
}
