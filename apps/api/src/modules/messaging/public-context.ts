import { messagingMessages as messages, messagingOutbox as outbox, type Tx } from "@ocw/db";
import { and, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";
import type { ExternalSource } from "../ai-chat";
import type { ApprovedProfile, Generation } from "./budget";
import { inPurpose } from "./purpose";

// Even in an assigned thread, staff replies and messages submitted for other purposes are private.
export async function publicContext(
  tx: Tx,
  g: Generation,
  p: ApprovedProfile,
): Promise<ExternalSource | null> {
  const [source] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.id, g.inputId),
        eq(messages.threadId, g.threadId),
        eq(messages.linkId, g.linkId),
        eq(messages.direction, "in"),
        gt(messages.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (!source?.body || !inPurpose(p.scope, source.body)) return null;
  const rows = await tx
    .select({ id: messages.id, direction: messages.direction, body: messages.body })
    .from(messages)
    .leftJoin(outbox, eq(outbox.messageId, messages.id))
    .where(
      and(
        eq(messages.threadId, g.threadId),
        eq(messages.linkId, g.linkId),
        lte(messages.id, g.inputId),
        gt(messages.expiresAt, sql`clock_timestamp()`),
        or(
          eq(messages.direction, "in"),
          and(
            eq(messages.direction, "automatic"),
            inArray(outbox.state, ["submitted", "delivered"]),
            sql`exists(select 1 from app.messaging_generations prior where prior.id=${outbox.generationId} and prior.profile_id=${g.profileId} and prior.assignment=${g.assignment})`,
          ),
        ),
      ),
    )
    .orderBy(desc(messages.id))
    .limit(6);
  const history: ExternalSource["history"] = [];
  for (const row of rows) {
    if (!row.body || row.direction === "human" || (row.direction === "in" && !inPurpose(p.scope, row.body)))
      continue;
    if (row.direction === "in" && row.id !== g.inputId) continue;
    history.unshift({ direction: row.direction, body: row.body });
  }
  const { name, purpose, instructions, languages } = p.scope;
  return { purpose: "external", profile: { name, purpose, instructions, languages }, history };
}
