import { agreedDeadline, CoordinationBrief, CoordinationEvent } from "@ocw/contracts";
import { coordinationCases, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";
import { conflict, notFound } from "../../lib/errors";

type CaseRef = { id: string; version: number };

/** The `open_key` of the private chat that prepares one revision of a coordination case. */
export const caseChatKey = (ref: CaseRef) => `coordination:${ref.id.toLowerCase()}:${ref.version}`;

/** The case a chat was opened to prepare, from its `open_key`. */
export function caseOfChatKey(openKey: string | null): CaseRef | null {
  const [, id, version] = /^coordination:([0-9a-f-]{36}):(\d+)$/u.exec(openKey ?? "") ?? [];
  return id && version ? { id, version: Number(version) } : null;
}

/** The exact revision of a case as its participant's private brief: 404 to anyone else, 409 once it moved on. */
export async function readCaseBrief(tx: Tx, me: string, ref: CaseRef) {
  const [item] = await tx
    .select()
    .from(coordinationCases)
    .where(eq(coordinationCases.id, ref.id))
    .for("share");
  if (!item || (item.recipientId !== me && item.senderId !== me)) throw notFound();
  if (item.version !== ref.version) throw conflict("Review the latest update first.");
  const events = CoordinationEvent.array().parse(item.events);
  const brief = CoordinationBrief.parse({
    subject: item.subject,
    state: item.state,
    direction: item.senderId === me ? "outgoing" : "incoming",
    dueAt: agreedDeadline(events, item.dueAt),
    updates: events.slice(-6).map((e) => ({
      by: e.actorId === me ? "me" : "teammate",
      action: e.action,
      note: e.proposedDueAt ? `Proposed date: ${e.proposedDueAt}. ${e.note}`.slice(0, 1200) : e.note,
    })),
  });
  return { item, brief };
}
