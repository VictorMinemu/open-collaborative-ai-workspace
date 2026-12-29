import {
  EventTypes,
  MUTABLE_NOTICE_KINDS,
  MutableNoticeKind,
  NOTICE_LIMITS,
  type Notice,
  type NoticeClearAllResult,
  type NoticeCount,
  type NoticeKind,
  type NoticeLink,
  type NoticeList,
  type NoticePreferences,
  type NoticePreferencesUpdate,
  type NoticeRecovery,
  type NoticeStateUpdate,
  type NoticesClearedEvent,
  type NoticeTab,
  type NoticeUpdatedEvent,
  WorkAlertNotice,
  WorkSessionFollowEvent,
} from "@ocw/contracts";
import { noticeMutes, notices, personPreferences, type Tx, tenantOf, workApprovals } from "@ocw/db";
import { and, asc, count, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import type { Core } from "../../core";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { personTimeZone } from "../identity";
import { loadPrefs } from "../notification";
import type { PermissionService } from "../organization";
import { workApprovalRecipients } from "../work-session";
import { approvalNoticeSource } from "./approval-alerts";
import { noticeScope, projectDigestBodies } from "./digest";
import { isFailure, projectRecovery, resolveRecovery } from "./recovery";

/**
 * Phase 07.24 (D-05, D-07, D-09): a person's own notices. Every query here runs in the person's tenant transaction AND
 * filters `user_id = <the caller>`: the strict owner-only RLS policy (`notices_owner_only`) is the backstop, never the
 * only filter. Nothing here writes a notice (lib/notices.ts does, through `app.insert_notice`). Reading and marking
 * one's own notices is personal reading state, like read markers, and is not audited; only Clear all is (D-09).
 */

type NoticeRow = typeof notices.$inferSelect;

const NOT_FOUND = "Notice not found";

const iso = (v: string | null): string | null => (v === null ? null : new Date(v).toISOString());

function linkOf(row: NoticeRow): NoticeLink | null {
  switch (row.linkKind) {
    case "conversation":
      return row.linkConversationId ? { kind: "conversation", conversationId: row.linkConversationId } : null;
    case "message":
      return row.linkConversationId && row.linkRefId
        ? { kind: "message", conversationId: row.linkConversationId, messageId: row.linkRefId }
        : null;
    case "automation":
      return row.linkRefId ? { kind: "automation", automationId: row.linkRefId } : null;
    case "follow_up":
      return row.linkRefId && row.agentId
        ? { kind: "follow_up", agentId: row.agentId, id: row.linkRefId }
        : null;
    case "scheduled":
      // The agent is the notice's own; once that agent is deleted (`agent_id` set null) there is nowhere to go.
      return row.linkRefId && row.agentId
        ? { kind: "scheduled", automationId: row.linkRefId, agentId: row.agentId }
        : null;
    case "usage":
      return { kind: "usage" };
    case "meeting":
      return row.linkRefId ? { kind: "meeting", occurrenceId: row.linkRefId } : null;
    case "advanced_connections":
      return { kind: "advanced_connections" };
    case "account_pool":
      return { kind: "account_pool" };
    case "connector_proposal":
      return row.linkRefId ? { kind: "connector_proposal", proposalId: row.linkRefId } : null;
    case "connector":
      return row.linkRefId ? { kind: "connector", serverId: row.linkRefId } : null;
    // 07.27 (D-46): a skill or a skill review, by id only (`link_ref_id`).
    case "skill":
      return row.linkRefId ? { kind: "skill", skillId: row.linkRefId } : null;
    case "approval":
      return row.linkRefId ? { kind: "approval", approvalId: row.linkRefId } : null;
    case "messaging_thread":
      return row.linkRefId ? { kind: "messaging_thread", threadId: row.linkRefId } : null;
    case "messaging_queue":
      return { kind: "messaging_queue" };
    case "work_approval":
      return row.linkRefId ? { kind: "work_approval", sessionId: row.linkRefId } : null;
    case "work_session":
      return row.linkRefId ? { kind: "work_session", sessionId: row.linkRefId } : null;
    case "skill_review":
      return row.linkRefId ? { kind: "skill_review", reviewId: row.linkRefId } : null;
    case "device_requests":
      return row.linkRefId ? { kind: "device_requests", deviceId: row.linkRefId } : null;
    default:
      return null;
  }
}

/** A stored notice as its owner reads it. */
export function toNotice(row: NoticeRow, recovery?: NoticeRecovery, digest?: string): Notice {
  const link = linkOf(row);
  return {
    id: row.id,
    kind: row.kind,
    source: row.source,
    ...(isFailure(row.kind)
      ? projectRecovery(row, recovery)
      : {
          agentId: row.agentId,
          link,
          title: row.title,
          body: row.kind === "digest.daily" ? (digest ?? null) : row.body,
        }),
    state: row.state,
    silent: row.silent,
    snoozedUntil: iso(row.snoozedUntil),
    seenAt: iso(row.seenAt),
    doneAt: iso(row.doneAt),
    createdAt: iso(row.createdAt) as string,
  };
}

/**
 * Opaque keyset cursor: the tab it was minted for, the last row's sort instant at full precision (microseconds: a JS
 * Date would drop them and skip rows) and its id. Strict: anything else is 400, never a different page.
 */
const Cursor = z.strictObject({
  k: z.enum(["open", "snoozed", "done"]),
  t: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/),
  id: z.uuid(),
});
type Cursor = z.infer<typeof Cursor>;
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeCursor(raw: string, tab: NoticeTab): Cursor {
  let cursor: Cursor;
  try {
    cursor = Cursor.parse(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")));
  } catch {
    throw badRequest("Invalid cursor", "invalid_cursor");
  }
  if (cursor.k !== tab) throw badRequest("Invalid cursor", "invalid_cursor");
  return cursor;
}

/**
 * Each tab's states and order (UI-SPEC R6): Open (open and seen, newest first), Snoozed (the soonest back first), Done
 * (the latest done first); the id breaks ties in the same direction.
 */
const TABS = {
  open: { states: ["open", "seen"], column: notices.createdAt, direction: "desc" },
  snoozed: { states: ["snoozed"], column: notices.snoozedUntil, direction: "asc" },
  done: { states: ["done"], column: notices.doneAt, direction: "desc" },
} as const satisfies Record<
  NoticeTab,
  { states: readonly Notice["state"][]; column: unknown; direction: string }
>;

type FollowLinks = Pick<Core, "followUpLinks">;
async function projectRows(
  tx: Tx,
  perms: PermissionService,
  rows: NoticeRow[],
  core: FollowLinks,
  sources: SQL,
) {
  const links = await core.followUpLinks?.(
    tx,
    rows.flatMap((row) =>
      row.kind === "follow_up.due" &&
      row.linkRefId &&
      row.sourceRefId === row.linkRefId &&
      row.sourceRefType === "follow_up"
        ? [row.linkRefId]
        : [],
    ),
  );
  const recovery = await resolveRecovery(tx, perms, rows);
  const digest = await projectDigestBodies(
    tx,
    rows.filter((r) => r.kind === "digest.daily"),
    sources,
  );
  return rows.map((r) => {
    const summary = digest.get(r.id);
    const item = toNotice(r, recovery.get(r.id), summary?.body);
    if (summary) item.title = summary.title;
    if (r.kind === "work_session.follow" && r.sourceRefId)
      item.follow = {
        recipientId: r.userId,
        sourceId: r.sourceRefId,
        event: WorkSessionFollowEvent.parse(r.dedupeKey?.split(":")[1]),
      };
    if (
      item.kind === "follow_up.due" &&
      !(item.link?.kind === "follow_up" && item.agentId && links?.get(item.link.id) === item.agentId)
    )
      return { ...item, agentId: null, link: null, body: null };
    return item;
  });
}
async function projectOne(tx: Tx, perms: PermissionService, row: NoticeRow, core: FollowLinks, sources: SQL) {
  const [item] = await projectRows(tx, perms, [row], core, sources);
  if (!item) throw notFound(NOT_FOUND);
  return item;
}
/** One page (`NOTICE_LIMITS.pageSize`) of `userId`'s notices in `tab`, after `cursor` when given. */
export async function listNotices(
  tx: Tx,
  userId: string,
  p: { tab: NoticeTab; cursor?: string | undefined },
  perms: PermissionService,
  core: FollowLinks,
): Promise<NoticeList> {
  const { visible, sources } = await noticeScope(tx, perms);
  const tab = TABS[p.tab];
  const after = p.cursor ? decodeCursor(p.cursor, p.tab) : null;
  const key = sql<string>`to_char(${tab.column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
  let page: SQL | undefined;
  if (after) {
    page =
      tab.direction === "desc"
        ? sql`(${tab.column}, ${notices.id}) < (${after.t}::timestamptz, ${after.id}::uuid)`
        : sql`(${tab.column}, ${notices.id}) > (${after.t}::timestamptz, ${after.id}::uuid)`;
  }
  const order =
    tab.direction === "desc" ? [desc(tab.column), desc(notices.id)] : [asc(tab.column), asc(notices.id)];
  const rows = await tx
    .select({ row: notices, key })
    .from(notices)
    .where(and(eq(notices.userId, userId), inArray(notices.state, [...tab.states]), visible, page))
    .orderBy(...order)
    .limit(NOTICE_LIMITS.pageSize + 1);
  const items = rows.slice(0, NOTICE_LIMITS.pageSize);
  const last = items.at(-1);
  return {
    items: await projectRows(
      tx,
      perms,
      items.map((r) => r.row),
      core,
      sources,
    ),
    nextCursor:
      rows.length > NOTICE_LIMITS.pageSize && last
        ? encodeCursor({ k: p.tab, t: last.key, id: last.row.id })
        : null,
  };
}

/** The badge: `userId`'s open notices not seen yet, without the ones that arrived silently under the digest (D-08). */
export async function countUnseen(tx: Tx, userId: string, perms: PermissionService): Promise<NoticeCount> {
  const { visible } = await noticeScope(tx, perms);
  const [row] = await tx
    .select({ n: count() })
    .from(notices)
    .where(
      and(
        eq(notices.userId, userId),
        eq(notices.state, "open"),
        isNull(notices.seenAt),
        eq(notices.silent, false),
        visible,
      ),
    );
  return { unseen: Number(row?.n ?? 0) };
}

/**
 * `PATCH /me/notices/:id` (D-07): Seen (stays in Open, dimmed: `seen_at` kept from the first time), Done (to the Done
 * tab, `done_at` now), Open (Mark as new on a notice already in Open: `seen_at` cleared, so it is unseen and counted
 * again; Move back from Snoozed or Done: `done_at` and `snoozed_until` cleared, `seen_at` kept) and
 * Snoozed (to the Snoozed tab until `snoozedUntil`, `seen_at` kept). A snooze schedules one `notice.unsnooze` in the same
 * transaction, ids only, starting at that instant; a later re-snooze, Move back or Done leaves that job stale and
 * `app.unsnooze_notice` then changes nothing (plan 07). Anyone else's id is 404 and changes nothing (and queues
 * nothing). The owner's other tabs and devices hear `notice.updated` on her `user:` stream; nothing is audited (D-09).
 */
export async function updateState(
  tx: Tx,
  deps: Pick<Core, "realtime" | "jobs" | "followUpLinks">,
  userId: string,
  id: string,
  update: NoticeStateUpdate,
  perms: PermissionService,
): Promise<Notice> {
  if (update.state === "snoozed") return snooze(tx, deps, userId, id, new Date(update.snoozedUntil), perms);
  const set =
    update.state === "seen"
      ? {
          state: "seen" as const,
          seenAt: sql`coalesce(${notices.seenAt}, now())`,
          doneAt: null,
          snoozedUntil: null,
        }
      : update.state === "done"
        ? { state: "done" as const, doneAt: sql`coalesce(${notices.doneAt}, now())`, snoozedUntil: null }
        : {
            state: "open" as const,
            // Mark as new (the notice is already in Open): forget it was seen. A move back from Snoozed or Done keeps it.
            seenAt: sql`case when ${notices.state} in ('open', 'seen') then null else ${notices.seenAt} end`,
            doneAt: null,
            snoozedUntil: null,
          };
  const { visible, sources } = await noticeScope(tx, perms);
  const [row] = await tx
    .update(notices)
    .set({ ...set, updatedAt: sql`now()` })
    .where(and(eq(notices.id, id), eq(notices.userId, userId), visible))
    .returning();
  if (!row) throw notFound(NOT_FOUND);
  const ev: NoticeUpdatedEvent = { noticeId: row.id, state: row.state };
  await deps.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticeUpdated, ev);
  return projectOne(tx, perms, row, deps, sources);
}

/**
 * Snooze (D-07): the contract already bounded `until` (after now, at most `snoozeMaxDays` ahead). It is stored at the
 * millisecond the job starts at (a client may send microseconds or an offset): a job can then never start before its
 * notice is due, so `app.unsnooze_notice`'s due check never turns a timely job into a lost return. The singleton key
 * names the notice and the instant (`<noticeId>:<epoch seconds>`) so each snooze's job is traceable.
 */
async function snooze(
  tx: Tx,
  deps: Pick<Core, "realtime" | "jobs" | "followUpLinks">,
  userId: string,
  id: string,
  until: Date,
  perms: PermissionService,
): Promise<Notice> {
  const { visible, sources } = await noticeScope(tx, perms);
  const [row] = await tx
    .update(notices)
    .set({
      state: "snoozed",
      snoozedUntil: until.toISOString(),
      doneAt: null,
      updatedAt: sql`now()`,
    })
    .where(and(eq(notices.id, id), eq(notices.userId, userId), visible))
    .returning();
  if (!row) throw notFound(NOT_FOUND);
  // Ids only (T-0724-22-I): the queue's strict schema refuses anything else.
  await deps.jobs.sendInTx(
    tx,
    "notice.unsnooze",
    { organizationId: row.organizationId, noticeId: row.id },
    {
      startAfter: until,
      singletonKey: `${row.id}:${Math.floor(until.getTime() / 1000)}`,
    },
  );
  const ev: NoticeUpdatedEvent = { noticeId: row.id, state: row.state };
  await deps.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticeUpdated, ev);
  return projectOne(tx, perms, row, deps, sources);
}

/** Workers use the same owner visibility check and never need a title or link. */
export async function canDeliverNotice(tx: Tx, perms: PermissionService, userId: string, id: string) {
  const { visible } = await noticeScope(tx, perms);
  const [row] = await tx
    .select({ id: notices.id })
    .from(notices)
    .where(and(eq(notices.id, id), eq(notices.userId, userId), visible))
    .limit(1);
  return !!row;
}

/** One of `userId`'s notices; anyone else's id (or an unknown one) is 404. */
export async function getNotice(
  tx: Tx,
  userId: string,
  id: string,
  perms: PermissionService,
  deps: FollowLinks,
): Promise<Notice> {
  const { visible, sources } = await noticeScope(tx, perms);
  const [row] = await tx
    .select()
    .from(notices)
    .where(and(eq(notices.id, id), eq(notices.userId, userId), visible))
    .limit(1);
  if (!row) throw notFound(NOT_FOUND);
  return projectOne(tx, perms, row, deps, sources);
}

/** Read the same owner-only notice with current delivery settings. The follow lookup already
 * checks the membership, read grant, mute, subscription epoch and exact source in this transaction. */
export async function getWorkAlertNotice(
  tx: Tx,
  userId: string,
  id: string,
  perms: PermissionService,
  deps: FollowLinks,
): Promise<WorkAlertNotice> {
  const notice = await getNotice(tx, userId, id, perms, deps);
  const prefs = await loadPrefs(tx, userId);
  if (!prefs.desktopEnabled || (prefs.dndUntil && Date.parse(prefs.dndUntil) > Date.now()))
    throw notFound(NOT_FOUND);
  if (notice.kind === "work_session.follow" && (await digestSettings(tx, userId)).digestEnabled)
    throw notFound(NOT_FOUND);
  let workApproval: WorkAlertNotice["workApproval"];
  if (notice.kind === "approval.waiting" && notice.link?.kind === "work_approval") {
    const source = await approvalNoticeSource(tx, userId, id);
    if (source?.kind !== "work_approval" || source.state !== "open" || source.ref !== notice.link.sessionId)
      throw notFound(NOT_FOUND);
    // An authorized request in a different session must never validate this link.
    const [pending] = await tx
      .select({ id: workApprovals.id })
      .from(workApprovals)
      .where(
        and(
          eq(workApprovals.organizationId, tenantOf(tx).organizationId),
          eq(workApprovals.id, source.approvalId),
          eq(workApprovals.workSessionId, source.ref),
          eq(workApprovals.status, "pending"),
          sql`${workApprovals.deadline} > now()`,
        ),
      )
      .limit(1);
    if (!pending || !(await workApprovalRecipients(tx, perms, pending.id, userId)).includes(userId))
      throw notFound(NOT_FOUND);
    workApproval = { recipientId: userId, approvalId: pending.id };
  }
  const result = WorkAlertNotice.safeParse({ notice, ...(workApproval && { workApproval }) });
  if (!result.success) throw notFound(NOT_FOUND);
  return result.data;
}

/**
 * `POST /me/notices/clear-all` (D-07, D-09): every open and seen notice of `userId` is marked done in one statement;
 * snoozed and done ones and anyone else's are untouched. When something moved, the owner's `user:` stream hears one
 * `notices.cleared { count }` (her other tabs refetch) and one audit row, actor the owner, records it with the count
 * only (never an id list, a title or a body). Nothing open answers `{ count: 0 }`: no event, no audit row.
 */
export async function clearAll(
  tx: Tx,
  deps: Pick<Core, "realtime" | "audit">,
  userId: string,
  perms: PermissionService,
): Promise<NoticeClearAllResult> {
  const { visible } = await noticeScope(tx, perms);
  const cleared = await tx
    .update(notices)
    .set({ state: "done", doneAt: sql`now()`, snoozedUntil: null, updatedAt: sql`now()` })
    .where(and(eq(notices.userId, userId), inArray(notices.state, ["open", "seen"]), visible))
    .returning({ id: notices.id });
  const count = cleared.length;
  if (count === 0) return { count };
  const ev: NoticesClearedEvent = { count };
  await deps.realtime.appendEvent(tx, `user:${userId}`, EventTypes.noticesCleared, ev);
  await deps.audit.record(tx, {
    action: "notice.cleared_all",
    actorKind: "user",
    actorId: userId,
    userId,
    resourceType: "notice",
    resourceId: null,
    metadata: { count },
  });
  return { count };
}

// ---------------------------------------------------------------- preferences and mutes (D-07, D-08, D-09)

/** The digest time when the person never chose one (the column's default, UI-SPEC § 6). */
const DEFAULT_DIGEST_TIME = "09:00";

/** The digest settings stored for `userId`, the defaults when there is no row yet. */
async function digestSettings(
  tx: Tx,
  userId: string,
): Promise<{ digestEnabled: boolean; digestTime: string }> {
  const [row] = await tx
    .select({ digestEnabled: personPreferences.digestEnabled, digestTime: personPreferences.digestTime })
    .from(personPreferences)
    .where(eq(personPreferences.userId, userId))
    .limit(1);
  return { digestEnabled: row?.digestEnabled ?? false, digestTime: row?.digestTime ?? DEFAULT_DIGEST_TIME };
}

/**
 * `GET /me/notice-preferences` (D-07, D-08, D-32): `userId`'s digest settings (off and 09:00 until she changes them),
 * her muted kinds in `NoticeKind` order, and the zone the digest runs in (read through identity's one read path; null
 * until the web sets it). Filtered by `user_id`; the owner backstop policies are the second line.
 */
export async function getPreferences(tx: Tx, userId: string): Promise<NoticePreferences> {
  const settings = await digestSettings(tx, userId);
  const rows = await tx
    .select({ kind: noticeMutes.kind })
    .from(noticeMutes)
    .where(eq(noticeMutes.userId, userId));
  const muted = new Set<string>(rows.map((r) => r.kind));
  return {
    ...settings,
    mutedKinds: MUTABLE_NOTICE_KINDS.filter((kind) => muted.has(kind)),
    timeZone: await personTimeZone(tx, userId),
  };
}

/**
 * `PUT /me/notice-preferences` (D-08, D-09): changes only the digest's on/off and time, creating the person's row when
 * she has none (the zone and the last digest date keep their values: they are never part of this write). A change is
 * audited as `notice.digest_settings_updated` with the resulting on/off only, never the time or the zone; a PUT that
 * changes nothing writes and records nothing. Answers the preferences as `GET` does.
 */
export async function updatePreferences(
  tx: Tx,
  deps: Pick<Core, "audit">,
  userId: string,
  update: NoticePreferencesUpdate,
): Promise<NoticePreferences> {
  const before = await digestSettings(tx, userId);
  const next = {
    digestEnabled: update.digestEnabled ?? before.digestEnabled,
    digestTime: update.digestTime ?? before.digestTime,
  };
  if (next.digestEnabled !== before.digestEnabled || next.digestTime !== before.digestTime) {
    const { organizationId } = tenantOf(tx);
    const updatedAt = new Date().toISOString();
    await tx
      .insert(personPreferences)
      .values({ organizationId, userId, ...next, updatedAt })
      .onConflictDoUpdate({
        target: [personPreferences.organizationId, personPreferences.userId],
        set: { ...next, updatedAt },
      });
    await deps.audit.record(tx, {
      action: "notice.digest_settings_updated",
      actorKind: "user",
      actorId: userId,
      userId,
      resourceType: "notice",
      resourceId: null,
      metadata: { digestEnabled: next.digestEnabled },
    });
  }
  return getPreferences(tx, userId);
}

/** `kind` when the person may mute it; 409 `notice_kind_not_mutable` for a reminder, a security kind or the summary. */
function mutableKind(kind: NoticeKind): MutableNoticeKind {
  const parsed = MutableNoticeKind.safeParse(kind);
  if (!parsed.success) {
    throw conflict("Notices of this kind can't be muted", "notice_kind_not_mutable");
  }
  return parsed.data;
}

/**
 * `POST /me/notice-mutes` (D-07, D-09; T-0724-29-E): from now on no notice of `kind` is created for `userId`
 * (`app.insert_notice` consults the mutes, for mutable kinds only). Kinds outside `MUTABLE_NOTICE_KINDS` are 409 here,
 * refused by `notice_mutes_kind_check` in the database and ignored by the insert function. Muting again changes nothing
 * and records nothing; a new mute is audited `notice.muted { kind }`. Existing notices stay.
 */
export async function muteKind(
  tx: Tx,
  deps: Pick<Core, "audit">,
  userId: string,
  kind: NoticeKind,
): Promise<void> {
  const mutable = mutableKind(kind);
  const { organizationId } = tenantOf(tx);
  const added = await tx
    .insert(noticeMutes)
    .values({ organizationId, userId, kind: mutable })
    .onConflictDoNothing()
    .returning({ kind: noticeMutes.kind });
  if (added.length === 0) return;
  await deps.audit.record(tx, {
    action: "notice.muted",
    actorKind: "user",
    actorId: userId,
    userId,
    resourceType: "notice",
    resourceId: null,
    metadata: { kind: mutable },
  });
}

/** `DELETE /me/notice-mutes/:kind` (D-07, D-09): notices of `kind` reach `userId` again; audited `notice.unmuted`. */
export async function unmuteKind(
  tx: Tx,
  deps: Pick<Core, "audit">,
  userId: string,
  kind: NoticeKind,
): Promise<void> {
  const mutable = mutableKind(kind);
  const removed = await tx
    .delete(noticeMutes)
    .where(and(eq(noticeMutes.userId, userId), eq(noticeMutes.kind, mutable)))
    .returning({ kind: noticeMutes.kind });
  if (removed.length === 0) return;
  await deps.audit.record(tx, {
    action: "notice.unmuted",
    actorKind: "user",
    actorId: userId,
    userId,
    resourceType: "notice",
    resourceId: null,
    metadata: { kind: mutable },
  });
}
