import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { cutChars } from "../artifact";
import { cleanLearningChat } from "../chat";
import { typedByPerson } from "./chat-evidence";

/** ADR-0198: what a person typed to their own agent, newest first. */
export interface OwnWords {
  at: string;
  text: string;
}

/**
 * Only words the person typed themselves, in their private chats with this agent, and only in chats nothing from outside
 * entered: the same rule memory learns by. Unlike learning, what the agent did with them does not matter here.
 */
export async function ownRecentWords(
  tx: Tx,
  p: { userId: string; agentId: string; since: Date; limit: number; maxChars: number },
): Promise<OwnWords[]> {
  const { rows } = await tx.execute<{ conversation_id: string; kind: string; body: string; at: Date }>(sql`
    select m.conversation_id, c.kind, m.body, m.created_at as at
    from app.messages m
    join app.conversations c on c.id=m.conversation_id and c.organization_id=m.organization_id
    join app.agent_chats a on a.conversation_id=c.id and a.organization_id=c.organization_id
    where a.owner_user_id=${p.userId} and a.agent_id=${p.agentId} and c.archived_at is null
      and m.author_id=${p.userId} and m.created_at>${p.since.toISOString()} and ${typedByPerson}
    order by m.created_at desc, m.id desc limit ${p.limit * 3}`);
  const clean = new Map<string, boolean>();
  const out: OwnWords[] = [];
  for (const m of rows) {
    if (out.length === p.limit) break;
    let ok = clean.get(m.conversation_id);
    if (ok === undefined) {
      ok = await cleanLearningChat(tx, { id: m.conversation_id, kind: m.kind }, p.userId);
      clean.set(m.conversation_id, ok);
    }
    const text = m.body.trim();
    if (ok && text) out.push({ at: new Date(m.at).toISOString(), text: cutChars(text, p.maxChars).text });
  }
  return out;
}
