import { mcpServers, messages, type Tx, watchedRecords } from "@ocw/db";
import { and, eq } from "drizzle-orm";

type WatchedRow = typeof watchedRecords.$inferSelect;
type ServerRow = typeof mcpServers.$inferSelect;
/**
 * The watched record of a turn: the one whose card is the thread root of the turn's message (a mention in the card's
 * thread, or a 07.5 re-run on an approval card posted there), on the same board, watched by this bot. Null otherwise.
 */
export async function watchedForTurn(
  tx: Tx,
  turn: { messageId: string; agentId: string },
): Promise<{ w: WatchedRow; server: ServerRow } | null> {
  const [m] = await tx
    .select({ id: messages.id, threadId: messages.threadId, conversationId: messages.conversationId })
    .from(messages)
    .where(eq(messages.id, turn.messageId))
    .limit(1);
  if (!m) return null;
  const [w] = await tx
    .select()
    .from(watchedRecords)
    .where(
      and(
        eq(watchedRecords.cardMessageId, m.threadId ?? m.id),
        eq(watchedRecords.conversationId, m.conversationId),
        eq(watchedRecords.agentId, turn.agentId),
      ),
    )
    .limit(1)
    .for("share");
  if (!w) return null;
  const [server] = await tx
    .select()
    .from(mcpServers)
    .where(eq(mcpServers.id, w.mcpServerId))
    .limit(1)
    .for("share");
  return server ? { w, server } : null;
}
