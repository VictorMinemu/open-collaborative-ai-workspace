import { Id, PRIVATE_BOT_CHAT_KINDS } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { GrowthRun } from "./evidence";

export type ReactionReader = typeof import("../chat").ownerReactionSignals;

/** Only the id of the reply, its turn and its timestamp can join private feedback.
 * Never read bot prose. The human source and the exact skill use must separately
 * pass the normal provenance, scope and version checks. */
export async function currentDownReplies(
  tx: Tx,
  reader: ReactionReader | undefined,
  run: GrowthRun,
  lock: boolean,
) {
  const result = new Map<string, { messageId: string; reactedAt: string }>();
  const { ownerUserId: userId, organizationId, agentId, windowStart, windowEnd } = run;
  const tenant = tenantOf(tx);
  if (
    !reader ||
    run.trigger !== "nightly" ||
    !windowStart ||
    !windowEnd ||
    tenant.userId !== userId ||
    tenant.organizationId !== organizationId
  )
    return result;
  const since = new Date(windowStart);
  const until = Date.parse(windowEnd);
  const current = async () => {
    const rows = await reader(tx, { agentId, userId, since, limit: 100 });
    const up = new Set(rows.filter((r) => r.direction === "up").map((r) => r.messageId));
    const down = new Map<string, string>();
    for (const { messageId, direction, reactedAt } of rows.slice(0, 100)) {
      const at = Date.parse(reactedAt);
      if (
        direction !== "down" ||
        up.has(messageId) ||
        !Id.safeParse(messageId).success ||
        !(at >= since.getTime() && at < until)
      )
        continue;
      const previous = down.get(messageId);
      if (!previous || Date.parse(previous) < at) down.set(messageId, reactedAt);
    }
    return down;
  };
  const candidates = await current();
  if (!candidates.size) return result;
  const { rows } = await tx.execute<{ reply: string; request: string; posted: Date }>(sql`
 select a.id as reply,m.id as request,a.created_at as posted
 from app.messages a
 join app.agent_turns t on t.event_id=a.turn_event_id and t.conversation_id=a.conversation_id
 join app.messages m on m.id=t.message_id and m.conversation_id=a.conversation_id
 join app.conversations c on c.id=a.conversation_id
 where a.id=any(${`{${Array.from(candidates.keys()).join(",")}}`}::uuid[])
 and a.author_kind='agent' and a.author_id=${agentId} and a.status='sent' and a.deleted_at is null and a.edited_at is null
 and a.thread_id is null and a.origin_ref is null and a.origin_kind=t.origin_kind
 and not exists(select from app.message_cards card where card.message_id=a.id)
 and not exists(select from app.attachments file where file.message_id=a.id)
 and t.agent_id=${agentId} and t.user_id=${userId} and t.done_at is not null and t.stopped_at is null and not t.tainted
 and m.author_kind='user' and m.author_id=${userId} and m.learning_invocation_id is not null and m.learning_feedback is not null
 and coalesce(m.edited_at,m.created_at)<=a.created_at
 and c.kind=any(${`{${PRIVATE_BOT_CHAT_KINDS.join(",")}}`}::text[]) and c.archived_at is null
 and not exists(select from app.conversation_members cm where cm.conversation_id=c.id and cm.member_kind='user' and cm.member_id<>${userId})
 order by a.id
 ${lock ? sql`for share of a,t` : sql``}`);
  // Chat serializes rating changes on the reply. After taking the same lock,
  // require the exact rating again so a withdrawal or re-add cannot race a save.
  const confirmed = lock && rows.length ? await current() : candidates;
  for (const { request, reply, posted } of rows) {
    const reactedAt = candidates.get(reply);
    if (
      !reactedAt ||
      confirmed.get(reply) !== reactedAt ||
      Date.parse(reactedAt) < new Date(posted).getTime()
    )
      continue;
    const prior = result.get(request);
    if (!prior || Date.parse(prior.reactedAt) < Date.parse(reactedAt))
      result.set(request, { messageId: reply, reactedAt });
  }
  return result;
}
