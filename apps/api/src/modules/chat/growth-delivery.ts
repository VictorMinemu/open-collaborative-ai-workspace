import { hasDmKey, PRIVATE_BOT_CHAT_KINDS } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { ConversationAccess } from "./access";
import { cleanLearningChat } from "./learning-origin";

/** An existing owner's DM, or a clean owner chat with exactly that agent. Never
 * create a destination or silently move an existing suggestion to another chat. */
export async function privateReviewChat(
  tx: Tx,
  access: ConversationAccess,
  p: { ownerUserId: string; agentId: string; conversationId?: string },
  lock = false,
) {
  const readable = await access.readableIds(tx, p.ownerUserId, { kinds: PRIVATE_BOT_CHAT_KINDS });
  const ids = p.conversationId ? readable.filter((id) => id === p.conversationId) : readable;
  if (!ids.length) return null;
  const { rows } = await tx.execute<{ id: string; kind: string }>(sql`
  select c.id,c.kind from app.conversations c where c.id=any(${`{${ids.join(",")}}`}::uuid[])
    and c.archived_at is null and c.visibility='private'
    and exists (select from app.conversation_members m where m.conversation_id=c.id and m.member_kind='agent' and m.member_id=${p.agentId})
    and exists (select from app.conversation_members m where m.conversation_id=c.id and m.member_kind='user' and m.member_id=${p.ownerUserId})
    and (select count(*) from app.conversation_members m where m.conversation_id=c.id)=2
    and not exists (select from app.agent_chats a where a.conversation_id=c.id and (a.owner_user_id<>${p.ownerUserId} or a.agent_id<>${p.agentId}))
  order by c.id ${lock ? sql`for share of c` : sql``}`);
  for (const candidate of rows.sort((a, b) => Number(hasDmKey(b.kind)) - Number(hasDmKey(a.kind)))) {
    if (lock) {
      const members = await tx.execute(
        sql`select member_id from app.conversation_members where conversation_id=${candidate.id} for share`,
      );
      if (members.rows.length !== 2) continue;
      await tx.execute(
        sql`select conversation_id from app.agent_chats where conversation_id=${candidate.id} for share`,
      );
    }
    if (await cleanLearningChat(tx, candidate, p.ownerUserId)) return candidate.id;
  }
  return null;
}
