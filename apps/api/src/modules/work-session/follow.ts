import { isAiChatKind } from "@ocw/contracts";
import { type Tx, tenantOf, type workLaunchOrigins } from "@ocw/db";
import { sql } from "drizzle-orm";
import { notFound } from "../../lib/errors";
import { readableConversation } from "../chat";

type LaunchBinding = Pick<
  typeof workLaunchOrigins.$inferSelect,
  "workSessionId" | "messageId" | "conversationId" | "generation" | "sourceKind"
>;
export type FollowSource = {
  conversation_id: string | null;
  source_kind: string | null;
  live: boolean | null;
};

/** An ordinary Phase 10 subscription has no origin dependency. An origin
 * dependency is checked by Chat as this particular reader, including the
 * AI module and channel deny rules. */
export async function currentFollowSource(tx: Tx, userId: string, source: FollowSource) {
  if (!source.conversation_id) return true;
  if (!source.live || !source.source_kind) return false;
  return readableConversation(
    tx,
    userId,
    source.conversation_id,
    isAiChatKind(source.source_kind) ? ["ai_chat"] : ["channel"],
  );
}

/** A concurrent narrowing must precede this decision or retire the row before committing. */
export async function lockFollowAccess(tx: Tx) {
  await tx.execute(
    sql`select pg_advisory_xact_lock_shared(hashtextextended('work-follow:'||${tenantOf(tx).organizationId}::text,0))`,
  );
}

export async function following(tx: Tx, sessionId: string, userId: string) {
  const {
    rows: [source],
  } = await tx.execute<FollowSource>(sql`
    select l.* from app.work_session_follows f
    left join lateral app.work_launch_follow_source(f.work_session_id,f.user_id,f.epoch) l on true
    where f.organization_id=${tenantOf(tx).organizationId} and f.work_session_id=${sessionId}
      and f.user_id=${userId} and f.revoked_at is null`);
  return !!source && currentFollowSource(tx, userId, source);
}

/** The route locks the session first. Keep member, audience and transition in this order. */
export async function setFollow(
  tx: Tx,
  sessionId: string,
  enabled: boolean,
  assertReadable: () => Promise<void>,
  resolveOrigin?: () => Promise<LaunchBinding>,
) {
  const { organizationId, userId } = tenantOf(tx);
  const member = await tx.execute(sql`
    select from app.org_members where organization_id=${organizationId}
    and user_id=${userId} and deactivated_at is null for share
  `);
  if (!member.rows.length) throw notFound("Work session not found");
  // The reader takes shared locks on the exact source, membership and root
  // before this advisory lock. A simultaneous removal can therefore commit
  // first or retire this epoch afterwards without a lock inversion.
  const binding = await resolveOrigin?.();
  await lockFollowAccess(tx);
  await assertReadable();
  if (
    binding &&
    (binding.workSessionId !== sessionId ||
      !userId ||
      !(await currentFollowSource(tx, userId, {
        conversation_id: binding.conversationId,
        source_kind: binding.sourceKind,
        live: true,
      })))
  )
    throw notFound();

  const result = await tx.execute<{ epoch: string }>(
    enabled
      ? sql`
    insert into app.work_session_follows (organization_id,work_session_id,user_id)
    values (${organizationId},${sessionId},${userId})
    on conflict (organization_id,work_session_id,user_id) do update set revoked_at=null
    where work_session_follows.revoked_at is not null returning epoch
  `
      : sql`
    update app.work_session_follows set revoked_at=clock_timestamp()
    where organization_id=${organizationId} and work_session_id=${sessionId}
      and user_id=${userId} and revoked_at is null returning epoch
  `,
  );
  // Only the operation that actually enabled this epoch can attach an
  // origin. A duplicate click must never convert an existing direct follow.
  const transitioned = result.rows[0];
  if (enabled && transitioned && binding) {
    await tx.execute(sql`insert into app.work_launch_follows
      (organization_id,work_session_id,user_id,epoch,conversation_id,message_id,generation)
      values (${organizationId},${sessionId},${userId},${transitioned.epoch},
        ${binding.conversationId},${binding.messageId},${binding.generation})`);
  }
  return !!transitioned;
}
