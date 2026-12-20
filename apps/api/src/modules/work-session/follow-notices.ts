import {
  EventTypes,
  WorkSessionCommentEvent,
  type WorkSessionCommentResult,
  type WorkSessionFollowSource,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { openApprovalNotice, writeFollowNotice } from "../../lib/notices";
import { type PermissionService, uuidArray } from "../organization";
import { sessionFactsForSessions, sessionFactsForUsers } from "./facts";
import { currentFollowSource, type FollowSource, lockFollowAccess } from "./follow";
import type { SessionRow, WorkSessionDeps } from "./service";

type UpdateDeps = Pick<WorkSessionDeps, "perms" | "notices" | "jobs">;
type Source =
  | { event: "waiting_approval"; approvers: readonly string[] }
  | { event: "prompt_completed" | "task_completed" | "task_failed" | "device_disconnected" }
  | { event: "mention"; targets: ReadonlySet<string>; registeredAt: string };
type Follower = FollowSource & {
  user_id: string;
  epoch: string;
  device_id: string;
  created_by: string;
  current: boolean;
};

async function readers(
  tx: Tx,
  perms: PermissionService,
  session: Pick<SessionRow, "id" | "deviceId" | "createdBy">,
  ids: readonly string[],
) {
  const facts = await sessionFactsForUsers(tx, session, ids);
  return perms.usersAllowed(tx, {
    candidates: ids.filter((id) => facts.has(id)),
    permission: "work_session.read",
    resourceFor: (id) => facts.get(id)!,
  });
}

export async function canMention(tx: Tx, perms: PermissionService, s: SessionRow, ids: readonly string[]) {
  return ids.length === 0 || (await readers(tx, perms, s, ids)).length === ids.length;
}

/** The session is locked and the source transition has succeeded. Only a
 * system transaction can enumerate candidates. Recheck read in bounded
 * batches and bind mentions to subscriptions already active at registration. */
async function* followers(
  tx: Tx,
  perms: PermissionService,
  sessionId: string,
  sourceId: string,
  source: Source,
): AsyncGenerator<WorkSessionFollowSource> {
  const { organizationId } = tenantOf(tx);
  const registeredAt = source.event === "mention" ? source.registeredAt : null;
  let after: string | null = null;
  for (;;) {
    const page: Follower[] = (
      await tx.execute<Follower>(sql`
     select f.user_id, f.epoch, s.device_id, s.created_by,l.*,
       (${registeredAt}::timestamptz is null or f.started_at<=${registeredAt}::timestamptz) as current
     from app.work_session_followers(${sessionId}::uuid,${after}::uuid) f
       join app.work_sessions s on s.id=${sessionId}::uuid and s.organization_id=${organizationId}
       left join lateral app.work_launch_follow_source(s.id,f.user_id,f.epoch) l on true
     order by f.user_id
   `)
    ).rows;
    const first = page[0];
    if (!first) break;
    const ids = page
      .filter((f) => f.current && (source.event !== "mention" || source.targets.has(f.user_id)))
      .map((f) => f.user_id);
    const allowed = new Set(
      await readers(
        tx,
        perms,
        { id: sessionId, deviceId: first.device_id, createdBy: first.created_by },
        ids,
      ),
    );
    for (const row of page) {
      const { user_id: userId, epoch } = row;
      if (allowed.has(userId) && (await currentFollowSource(tx, userId, row)))
        yield { sessionId, userId, epoch, sourceId, event: source.event };
    }
    if (page.length < 100) break;
    after = page.at(-1)!.user_id;
  }
}

export async function announceFollowUpdate(
  tx: Tx,
  core: UpdateDeps,
  sessionId: string,
  sourceId: string,
  source: Source,
) {
  if (!core.notices) return;
  await lockFollowAccess(tx);
  // Approval and informational recipients share the same per-user streams.
  // Merge both ordered lists so overlapping sessions acquire them in UUID order.
  const approvers = source.event === "waiting_approval" ? source.approvers : [];
  let next = 0;
  async function announceApprovals(through?: string) {
    while (next < approvers.length && (!through || approvers[next]! <= through)) {
      await openApprovalNotice(tx, core, {
        userId: approvers[next++]!,
        approvalId: sourceId,
        link: { kind: "work_approval", sessionId },
      });
    }
  }
  for await (const follow of followers(tx, core.perms, sessionId, sourceId, source)) {
    await announceApprovals(follow.userId);
    if (approvers[next - 1] !== follow.userId) await writeFollowNotice(tx, core.notices, follow);
  }
  await announceApprovals();
}

/** A signed host disconnect may park several shared sessions in one commit.
 * Select one authorized session per person and lock user streams in UUID order. */
export async function announceDisconnect(tx: Tx, core: UpdateDeps, parked: string[], sourceId: string) {
  if (!core.notices || !parked.length) return;
  await lockFollowAccess(tx);
  const unique = new Map<string, WorkSessionFollowSource>();
  for (const sessionId of parked) {
    for await (const follow of followers(tx, core.perms, sessionId, sourceId, {
      event: "device_disconnected",
    }))
      if (!unique.has(follow.userId)) unique.set(follow.userId, follow);
  }
  for (const id of [...unique.keys()].sort()) await writeFollowNotice(tx, core.notices, unique.get(id)!);
}

/** Read the exact human event committed on the authorized stream, including
 * the database registration time. Never use a request as the delivery source. */
export async function announceMention(
  tx: Tx,
  core: UpdateDeps,
  occurrence: WorkSessionCommentResult,
  author: string,
) {
  const { sessionId, seq, commentId } = occurrence;
  const {
    rows: [row],
  } = await tx.execute<{ payload: unknown; registered_at: string }>(sql`
   select payload, created_at::text as registered_at from app.stream_events
   where organization_id=${tenantOf(tx).organizationId} and stream_id=${`ws:${sessionId}`}
     and seq=${seq} and type=${EventTypes.sessionComment} and actor_user_id=${author}`);
  const event = WorkSessionCommentEvent.safeParse(row?.payload).data;
  if (
    !row ||
    !event ||
    event.userId !== author ||
    event.sessionId !== sessionId ||
    event.commentId !== commentId
  )
    return;
  await announceFollowUpdate(tx, core, sessionId, commentId, {
    event: "mention",
    targets: new Set(event.mentionUserIds),
    registeredAt: row.registered_at,
  });
}

/**
 * The owner is the tenant principal. Resolve the current audience in pages
 * and return a relation of notice IDs, so callers filter before counting or
 * applying a cursor. Recheck the immutable occurrence and epoch in that read.
 */
export async function currentFollowSources(tx: Tx, perms: PermissionService) {
  const { organizationId, userId } = tenantOf(tx);
  const none = sql`select null::uuid where false`;
  if (!userId) return none;
  const allowed: string[] = [];
  let after: string | null = null;
  for (;;) {
    const sessions: (Pick<SessionRow, "id" | "createdBy" | "deviceId"> & FollowSource)[] = (
      await tx.execute<FollowSource & { id: string; createdBy: string; deviceId: string }>(sql`
      select s.id,s.created_by as "createdBy",s.device_id as "deviceId",l.*
        from app.work_session_follows f
        join app.work_sessions s on s.organization_id=f.organization_id and s.id=f.work_session_id
        left join lateral app.work_launch_follow_source(s.id,f.user_id,f.epoch) l on true
       where f.organization_id=${organizationId} and f.user_id=${userId} and f.revoked_at is null
         and (${after}::uuid is null or f.work_session_id>${after}::uuid)
       order by f.work_session_id limit 100 for share of f
    `)
    ).rows;
    if (!sessions.length) break;
    const facts = await sessionFactsForSessions(tx, sessions, [userId]);
    const readable = await perms.filterFor(
      tx,
      { kind: "user", userId },
      sessions.filter((s) => facts.get(s.id)?.has(userId)),
      "work_session.read",
      (s) => facts.get(s.id)!.get(userId)!,
    );
    for (const row of readable) if (await currentFollowSource(tx, userId, row)) allowed.push(row.id);
    if (sessions.length < 100) break;
    after = sessions.at(-1)!.id;
  }
  if (!allowed.length) return none;
  // A syntactically valid reference alone proves nothing. The author,
  // source session and occurrence must still agree with the original fact.
  return sql`
    select n.id from app.notices n
      join app.work_session_follows f on f.organization_id=n.organization_id
        and f.work_session_id=n.link_ref_id and f.user_id=n.user_id
      join app.org_members m on m.organization_id=n.organization_id and m.user_id=n.user_id
      join app.work_sessions s on s.organization_id=n.organization_id and s.id=n.link_ref_id
     where n.organization_id=${organizationId} and n.user_id=${userId}
       and n.kind='work_session.follow' and n.source_ref_type='work_session_event'
       and n.link_kind='work_session' and s.id=any(${uuidArray(allowed)})
       and m.deactivated_at is null and f.revoked_at is null
       and f.epoch::text=split_part(n.dedupe_key,':',4)
       and not exists(select from app.notice_mutes mu where mu.organization_id=n.organization_id
         and mu.user_id=n.user_id and mu.kind=n.kind)
       and case split_part(n.dedupe_key,':',2)
         when 'waiting_approval' then exists (
           select from app.work_approvals a where a.organization_id=n.organization_id
             and a.work_session_id=s.id and a.id=n.source_ref_id and a.status='pending' and a.deadline>now())
         when 'prompt_completed' then exists (
           select from app.work_prompts p where p.organization_id=n.organization_id
             and p.work_session_id=s.id and p.id=n.source_ref_id and p.status='completed' and p.completed_at is not null)
         when 'mention' then exists (
           select from app.stream_events e where e.organization_id=n.organization_id
             and e.stream_id='ws:'||s.id::text and e.type=${EventTypes.sessionComment}
             and e.actor_user_id::text=e.payload->>'userId' and e.payload->>'sessionId'=s.id::text
             and e.payload->>'commentId'=n.source_ref_id::text and e.payload->>'type'=e.type
             and e.payload->'mentionUserIds' @> jsonb_build_array(n.user_id::text)
             and e.created_at>=f.started_at)
         else exists (
           select from app.audit_events a where a.organization_id=n.organization_id
             and a.occurred_at=n.created_at and a.device_id=s.device_id and a.session_id=s.id::text
             and a.resource_type='work_session' and a.resource_id=s.id::text
             and a.metadata->>'sourceId'=n.source_ref_id::text
             and case split_part(n.dedupe_key,':',2)
               when 'task_completed' then a.actor_kind='device' and a.action='work_session.completed' and a.result='success'
               when 'task_failed' then a.actor_kind='device' and a.action='work_session.failed' and a.result='error'
               when 'device_disconnected' then a.actor_kind='system' and a.action='work_session.host_offline' and a.result='success'
               else false end)
         end`;
}
