import { messagingMessages as messages, messagingOutbox as outbox, type Tx } from "@ocw/db";
import { and, eq, gt, isNotNull, isNull, sql } from "drizzle-orm";
import type { Thread } from "./routing";

// Dispatchers may need to hold a conversation even when they cannot read the uncertain message.
export async function unreviewedDelivery(tx: Tx, t: Thread) {
  const [uncertain] = await tx
    .select({ id: outbox.id })
    .from(outbox)
    .where(
      and(
        eq(outbox.linkId, t.linkId),
        eq(outbox.threadId, t.id),
        eq(outbox.state, "unknown"),
        isNull(outbox.acknowledgedAt),
      ),
    )
    .limit(1);
  return uncertain?.id ?? null;
}

export async function needsReview(tx: Tx, t: Thread) {
  return !!(await unreviewedDelivery(tx, t));
}

// Cleanup runs independently. Never infer that a retained inbound still exists from a
// cached address or thread flag, and never let an expired input authorize another draft.
export async function hasInbound(tx: Tx, t: Thread) {
  const [source] = await tx
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.linkId, t.linkId),
        eq(messages.threadId, t.id),
        eq(messages.direction, "in"),
        gt(messages.expiresAt, sql`clock_timestamp()`),
        isNotNull(messages.body),
      ),
    )
    .limit(1);
  return !!source;
}
