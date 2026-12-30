import { type agentTurns, messages, pulseWakes, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { type ConsentProof, textShown } from "./chat-consent";

/**
 * ADR-0198: Pulse left in this chat a draft with gaps, which it told the server itself. ADR-0150 compares what goes out
 * only in a turn that holds outside content, so in any other a "yes" would send the draft with its gap, or with whatever
 * the agent put in it. Not only the message right before: the yes may come two messages later.
 */
export async function unfinishedDraft(
  tx: Tx,
  turn: Pick<typeof agentTurns.$inferSelect, "conversationId" | "userId">,
): Promise<boolean> {
  const [hit] = await tx
    .select({ id: pulseWakes.id })
    .from(pulseWakes)
    .innerJoin(messages, eq(messages.id, pulseWakes.messageId))
    .where(
      and(
        eq(pulseWakes.userId, turn.userId),
        eq(messages.conversationId, turn.conversationId),
        isNull(messages.deletedAt),
        sql`jsonb_array_length(coalesce(${pulseWakes.pending}->'gaps','[]'::jsonb))>0`,
      ),
    )
    .limit(1);
  return !!hit;
}

/** Whether what goes out after such a draft was written by the person or shown to them whole, as once outside content came. */
export async function finishedTextShown(tx: Tx, p: ConsentProof, args: unknown): Promise<boolean> {
  if (!(await unfinishedDraft(tx, p.turn))) return true;
  return textShown(tx, p.outside === "never" ? { ...p, outside: "earlier" } : p, args);
}
