import {
  BACKGROUND_ATTENTION,
  type ComposableNoticeKind,
  composeNoticeTitle,
  EventTypes,
  NOTICE_KINDS,
  NOTICE_LIMITS,
  type NoticeCreatedEvent,
  type NoticeLink,
  type NoticeUpdatedEvent,
  type WorkSessionFollowSource,
  workSessionFollowKey,
} from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../core";

/**
 * Phase 07.24 (D-05, D-06, D-09, D-25, D-29; ADR-0060): the one writer of notices. Every producer (an agent's
 * `ocw_notice`, the automation runner, long tasks, reminders, account-pool alerts, the daily digest) writes its notice
 * here, in the same transaction as its fact, through ONE call of `app.insert_notice` (SECURITY DEFINER; the app role
 * inserts no notice directly). The function decides membership, the person's mutes, digest silence and the dedupe key;
 * when it writes nothing (muted kind, a notice with that key already there, not an active member) the writer answers
 * null and announces nothing. A written notice is announced on its owner's `user:` stream only (`notice.created`: id,
 * kind and silence; never the title or the body), published after commit by `appendEvent`.
 *
 * The writer reads no notice and takes only `realtime`, so modules that hold no full `Core` (account-pool alerts) can
 * build one. Titles come from `composeNoticeTitle` and bodies are plain text (never Markdown, never audited); both are
 * validated by the routes before they get here, so an out-of-range title or body is a programming error and throws.
 */

/** What a notice's source reference names, by stable id (`notices_source_ref_check`). */
export type NoticeSourceRefType =
  | "work_session_event"
  | "usage_band"
  | "meeting_occurrence"
  | "agent_turn"
  | "automation"
  | "automation_run"
  | "follow_up"
  | "bot_task"
  | "pool_account"
  | "conversation";

export interface NoticeInput {
  /** The owner: the only person who will ever read it. */
  userId: string;
  kind: ComposableNoticeKind;
  agentId?: string | null;
  sourceRef?: { type: NoticeSourceRefType; id: string } | null;
  /** From `composeNoticeTitle`: one line, 1-120 characters. */
  title: string;
  /** Plain text, ≤ 500: an agent's or a reminder's own words, or the daily summary's lines. */
  body?: string | null;
  link?: NoticeLink | null;
  /** Makes the producer idempotent per person (1-200 characters). */
  dedupeKey?: string | null;
}

export interface WrittenNotice {
  id: string;
  /** Arrived under the person's daily digest: no toast, no live badge bump (D-08). */
  silent: boolean;
}

export interface NoticeWriter {
  /** One notice for `input.userId` in the caller's tenant transaction; null when nothing was written. */
  write(tx: Tx, input: NoticeInput): Promise<WrittenNotice | null>;
}

interface LinkColumns {
  kind: NoticeLink["kind"] | null;
  conversationId: string | null;
  refId: string | null;
}

function linkColumns(link: NoticeLink | null | undefined, agentId: string | null): LinkColumns {
  if (!link) return { kind: null, conversationId: null, refId: null };
  switch (link.kind) {
    case "conversation":
      return { kind: link.kind, conversationId: link.conversationId, refId: null };
    case "message":
      return { kind: link.kind, conversationId: link.conversationId, refId: link.messageId };
    case "automation":
      return { kind: link.kind, conversationId: null, refId: link.automationId };
    case "follow_up":
      if (link.agentId !== agentId) throw new Error("A follow-up must belong to the notice's agent");
      return { kind: link.kind, conversationId: null, refId: link.id };
    case "scheduled":
      // The agent of a `scheduled` link is the notice's own agent (read back from `agent_id`), never a second column.
      if (link.agentId !== agentId) throw new Error("a scheduled notice link names the notice's own agent");
      return { kind: link.kind, conversationId: null, refId: link.automationId };
    case "meeting":
      return { kind: link.kind, conversationId: null, refId: link.occurrenceId };
    case "usage":
    case "advanced_connections":
    case "account_pool":
      return { kind: link.kind, conversationId: null, refId: null };
    // 07.26 (D-28): a connector proposal or a registered MCP server, by id only (never a URL or host).
    case "connector_proposal":
      return { kind: link.kind, conversationId: null, refId: link.proposalId };
    case "connector":
      return { kind: link.kind, conversationId: null, refId: link.serverId };
    // 07.27 (D-46): a skill or a skill review, by id only (never a name, title or path); no conversation, a ref.
    case "skill":
      return { kind: link.kind, conversationId: null, refId: link.skillId };
    case "approval":
      return { kind: link.kind, conversationId: null, refId: link.approvalId };
    case "messaging_thread":
      return { kind: link.kind, conversationId: null, refId: link.threadId };
    case "messaging_queue":
      return { kind: link.kind, conversationId: null, refId: null };
    case "work_approval":
      return { kind: link.kind, conversationId: null, refId: link.sessionId };
    case "work_session":
      return { kind: link.kind, conversationId: null, refId: link.sessionId };
    case "skill_review":
      return { kind: link.kind, conversationId: null, refId: link.reviewId };
    case "device_requests":
      return { kind: link.kind, conversationId: null, refId: link.deviceId };
  }
}

export function createNoticeWriter(
  deps: Pick<Core, "realtime">,
  queueNativeAlert?: (tx: Tx, input: { userId: string; noticeId: string }) => Promise<void>,
): NoticeWriter {
  return {
    async write(tx, input) {
      // A producer may carry its old composed label. A digest or a later
      // owner read must never replay it after access is withdrawn.
      const failure =
        input.kind === "automation.paused" ||
        input.kind === "automation.budget_hit" ||
        input.kind === "automation.run_failed";
      const title =
        input.kind === "follow_up.due"
          ? composeNoticeTitle("follow_up.due", {})
          : failure && input.title !== "A scheduled run missed its time."
            ? BACKGROUND_ATTENTION
            : input.title;
      if (title.length < 1 || title.length > NOTICE_LIMITS.titleMax)
        throw new Error("notice title out of range");
      const body = failure || input.kind === "follow_up.due" ? null : (input.body ?? null);
      if (body !== null && (body.length < 1 || body.length > NOTICE_LIMITS.bodyMax)) {
        throw new Error("notice body out of range");
      }
      const agentId = input.agentId ?? null;
      const source = NOTICE_KINDS[input.kind].source;
      const link = linkColumns(input.link, agentId);
      const ref = input.sourceRef ?? null;
      const res = await tx.execute<{ id: string; silent: boolean }>(sql`
        select id, silent from app.insert_notice(
          ${input.userId}::uuid, ${input.kind}, ${source}, ${agentId}::uuid, ${ref?.type ?? null},
          ${ref?.id ?? null}::uuid, ${title}, ${body}, ${link.kind}, ${link.conversationId}::uuid,
          ${link.refId}::uuid, ${input.dedupeKey ?? null})`);
      const row = res.rows[0];
      if (!row) return null;
      const ev: NoticeCreatedEvent = { noticeId: row.id, kind: input.kind, silent: row.silent };
      await deps.realtime.appendEvent(tx, `user:${input.userId}`, EventTypes.noticeCreated, ev);
      if (!row.silent && queueNativeAlert)
        await queueNativeAlert(tx, { userId: input.userId, noticeId: row.id });
      return { id: row.id, silent: row.silent };
    },
  };
}

/** Only the protected row carries the source and subscription. Realtime and
 * native delivery receive the same opaque notice ID as every other kind. */
export function writeFollowNotice(tx: Tx, writer: NoticeWriter, source: WorkSessionFollowSource) {
  return writer.write(tx, {
    userId: source.userId,
    kind: "work_session.follow",
    title: composeNoticeTitle("work_session.follow", {}),
    link: { kind: "work_session", sessionId: source.sessionId },
    sourceRef: { type: "work_session_event", id: source.sourceId },
    dedupeKey: workSessionFollowKey(source),
  });
}

type AlertDeps = Pick<Core, "notices"> & { jobs?: Pick<Core["jobs"], "sendInTx"> | null | undefined };
type ApprovalLink = Extract<NoticeLink, { kind: "approval" | "work_approval" }>;

/** A generic, live notice and an ids-only push job, committed with the waiting decision. */
export async function openApprovalNotice(
  tx: Tx,
  core: AlertDeps,
  p: { userId: string; approvalId: string; link: ApprovalLink },
) {
  const { userId, approvalId, link } = p;
  const notice = await core.notices?.write(tx, {
    userId,
    kind: "approval.waiting",
    title: composeNoticeTitle("approval.waiting", {}),
    link,
    dedupeKey: `${link.kind}:${approvalId}`,
  });
  if (notice)
    await core.jobs?.sendInTx(tx, "approval.push", {
      organizationId: tenantOf(tx).organizationId,
      userId,
      noticeId: notice.id,
    });
}

/** ADR-0154: the owner of a device hears that someone asks to start a session on it: who and where, never what. */
export async function openHostRequestNotice(
  tx: Tx,
  core: Pick<Core, "notices">,
  p: { ownerUserId: string; requestId: string; deviceId: string; person: string; device: string },
) {
  await core.notices?.write(tx, {
    userId: p.ownerUserId,
    kind: "work_session.host_request",
    title: composeNoticeTitle("work_session.host_request", { person: p.person, target: p.device }),
    link: { kind: "device_requests", deviceId: p.deviceId },
    dedupeKey: `device_requests:${p.requestId}`,
  });
}

/** Closes that notice once the request is no longer waiting (the database decides), whoever ended it. */
export async function closeHostRequestNotice(
  tx: Tx,
  core: Pick<Core, "realtime"> & Partial<Pick<Core, "notices">>,
  requestId: string,
) {
  if (!core.notices) return;
  const rows = await tx.execute<{ notice_id: string; user_id: string }>(sql`
    select * from app.resolve_host_request_notice(${requestId}::uuid)`);
  for (const { notice_id: noticeId, user_id: userId } of rows.rows) {
    const event: NoticeUpdatedEvent = { noticeId, state: "done" };
    await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticeUpdated, event);
  }
}

/** Close only after the source record has settled or expired, including for former deciders.
 * The worker also sends a replacement to each subscribed device using the same notification tag. */
export async function closeApprovalNotices(
  tx: Tx,
  core: AlertDeps & Pick<Core, "realtime">,
  kind: ApprovalLink["kind"],
  approvalId: string,
) {
  if (!core.notices) return;
  const rows = await tx.execute<{ notice_id: string; user_id: string }>(sql`
    select * from app.resolve_approval_notices(${kind},${approvalId}::uuid) order by user_id`);
  for (const { notice_id: noticeId, user_id: userId } of rows.rows) {
    const event: NoticeUpdatedEvent = { noticeId, state: "done" };
    await core.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticeUpdated, event);
    await core.jobs?.sendInTx(tx, "approval.push", {
      organizationId: tenantOf(tx).organizationId,
      userId,
      noticeId,
    });
  }
}
