import { PRIVATE_BOT_CHAT_KINDS } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { ConversationAccess } from "./access";

/** Independent of the uploader and task checks. Being the sole human left in
 * a room, or seeing a message via a file share, never makes it a private chat. */
export async function privateExportParent(tx: Tx, access: ConversationAccess, id: string, pin = false) {
  const { userId, organizationId } = tenantOf(tx);
  if (!userId || !(await access.isReadable(tx, userId, id, { kinds: [...PRIVATE_BOT_CHAT_KINDS] })))
    return null;
  const [parent] = (
    await tx.execute(sql`
   select ac.agent_id,ac.origin_kind,c.xmin::text as revision,
      (select m.xmin::text from app.conversation_members m where m.conversation_id=c.id
       and m.member_kind='user' and m.member_id=${userId} ${pin ? sql`for share` : sql``}) as membership
   from app.conversations c
   join app.agent_chats ac on ac.organization_id=c.organization_id and ac.conversation_id=c.id
   join app.agents a on a.organization_id=c.organization_id and a.id=ac.agent_id
   where c.id=${id} and c.organization_id=${organizationId} and c.archived_at is null
    and ac.archived_at is null and ac.owner_user_id=${userId} and ac.origin_kind in ('human','dm','chat_open')
    and a.scope='personal' and a.owner_user_id=${userId} and a.deleted_at is null
    and not exists(select from app.conversation_members m where m.conversation_id=c.id
      and not ((m.member_kind='user' and m.member_id=${userId}) or (m.member_kind='agent' and m.member_id=ac.agent_id)))
   ${pin ? sql`for share of c,ac,a` : sql``}
 `)
  ).rows;
  if (!parent?.membership || typeof parent.agent_id !== "string") return null;
  return {
    agentId: parent.agent_id,
    origin: parent.origin_kind,
    revision: parent.revision,
    membership: parent.membership,
  };
}
