import { BACKGROUND_ATTENTION, composeNoticeTitle, NOTICE_LIMITS } from "@ocw/contracts";
import { notices, personPreferences, type Tx, tenantOf } from "@ocw/db";
import { and, desc, eq, gt, ne, type SQL, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { createNoticeWriter } from "../../lib/notices";
import { createPermissionService, type PermissionService } from "../organization";
import { currentFollowSources } from "../work-session";
import { isFailure } from "./recovery";

/**
 * Phase 07.24 (D-08, D-33; AGS2-02): the daily summary. With the summary on, digestible notices arrive silent (decided
 * by `app.insert_notice`); once a day, at the person's chosen local time, they are gathered into ONE `digest.daily`
 * notice composed here from their count and titles. Deterministic text: no model is ever called.
 */

/** How many titles the summary lists before "and {m} more" (UI-SPEC § 6.7). */
const DIGEST_LINES = 5;
/** People the 15-minute sweep composes for per run (`app.due_notice_digests` caps it at 1000). */
const SWEEP_BATCH = 200;
/** Done notices deleted per round: the database function deletes at most 1000 per call, so a full page means more. */
const PURGE_BATCH = 1000;
/** Rounds per purge run (at most 10 000 notices a day); what is left waits for the next day. */
const PURGE_ROUNDS = 10;

/** The first `units` UTF-16 units of `text`, never splitting a code point, without trailing spaces. */
function cut(text: string, units: number): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > units) break;
    out += ch;
  }
  return out.trimEnd();
}

/** `text` shortened to at most `units` units, ending in "…" when it was shortened. */
function shorten(text: string, units: number): string {
  if (text.length <= units) return text;
  return `${cut(text, Math.max(0, units - 1))}…`;
}

/**
 * The summary's body: one "• {title}" line per title (newest first, at most five), then "and {m} more" when `total`
 * holds more. Within `NOTICE_LIMITS.bodyMax`: the titles share the room the bullets, line breaks and the last line
 * leave, shortest first (a short title gives its unused share to the longer ones), each cut ending in "…".
 */
export function digestBody(titles: readonly string[], total: number): string {
  const more = total - titles.length;
  const tail = more > 0 ? `and ${more} more` : null;
  const lineCount = titles.length + (tail === null ? 0 : 1);
  const frame = titles.length * "• ".length + (lineCount - 1) + (tail?.length ?? 0);
  let room = Math.max(0, NOTICE_LIMITS.bodyMax - frame);
  const shown = [...titles];
  const byLength = titles
    .map((_, i) => i)
    .sort((a, b) => (titles[a]?.length ?? 0) - (titles[b]?.length ?? 0));
  byLength.forEach((index, k) => {
    const share = Math.floor(room / (byLength.length - k));
    const title = shorten(titles[index] ?? "", Math.max(1, share));
    shown[index] = title;
    room -= title.length;
  });
  return [...shown.map((title) => `• ${title}`), ...(tail === null ? [] : [tail])].join("\n");
}

/** Records that `userId`'s summary for `localDate` is settled (never moving the date back). */
async function markDigested(tx: Tx, userId: string, localDate: string): Promise<void> {
  const { organizationId } = tenantOf(tx);
  const updatedAt = new Date().toISOString();
  await tx
    .insert(personPreferences)
    .values({ organizationId, userId, lastDigestOn: localDate, updatedAt })
    .onConflictDoUpdate({
      target: [personPreferences.organizationId, personPreferences.userId],
      set: {
        lastDigestOn: sql`greatest(${personPreferences.lastDigestOn}, excluded.last_digest_on)`,
        updatedAt,
      },
    });
}

/**
 * Composes `userId`'s summary for her local date `localDate`, in HER tenant transaction (`withTenant` with her user id:
 * her notices are readable only by her, T-0724-29-I). It gathers her silent notices that are not done and arrived
 * after her latest summary (in the last 24 hours when she never had one), newest first. None → nothing is written and
 * the day is still recorded, so the sweep stops asking today. Otherwise one `digest.daily` (non-silent, no link) is
 * written through the one writer with the dedupe key `digest:<localDate>`, so a day never gets two. Answers the new
 * notice's id, or null when nothing was written.
 */
export async function composeDigest(
  tx: Tx,
  core: Pick<Core, "realtime" | "notices" | "db" | "audit">,
  p: { userId: string; localDate: string },
): Promise<{ noticeId: string } | null> {
  // The instant of her latest summary, compared in SQL at full precision (a JS Date would drop the microseconds).
  const since = sql`coalesce(
    (select max(d.created_at) from app.notices d where d.user_id = ${p.userId}::uuid and d.kind = 'digest.daily'),
    now() - interval '24 hours')`;
  const sources = await currentFollowSources(tx, createPermissionService(core));
  const quiet = and(
    sql`(${notices.kind}<>'work_session.follow' or ${notices.id} in (${sources}))`,
    eq(notices.userId, p.userId),
    eq(notices.silent, true),
    ne(notices.state, "done"),
    gt(notices.createdAt, since),
  );
  const newest = await tx
    .select({ title: notices.title, kind: notices.kind, total: sql<number>`count(*) over()::int` })
    .from(notices)
    .where(quiet)
    .orderBy(desc(notices.createdAt), desc(notices.id))
    .limit(DIGEST_LINES);
  const total = newest[0]?.total ?? 0;
  let written: { id: string } | null = null;
  if (total > 0) {
    const writer = core.notices ?? createNoticeWriter(core);
    written = await writer.write(tx, {
      userId: p.userId,
      kind: "digest.daily",
      title: composeNoticeTitle("digest.daily", { count: total }),
      body: digestBody(
        newest.map((r) => (isFailure(r.kind) ? BACKGROUND_ATTENTION : r.title)),
        total,
      ),
      dedupeKey: `digest:${p.localDate}`,
    });
  }
  await markDigested(tx, p.userId, p.localDate);
  return written ? { noticeId: written.id } : null;
}

/**
 * The `notice.digest` sweep (every 15 minutes; empty payload, D-33): `app.due_notice_digests` names the people whose
 * summary time has passed today in their zone and who have none for that local date yet (ids and the date only, across
 * organizations, SECURITY DEFINER); each is composed in her own tenant transaction as her. One person's failure never
 * stops the others and is logged with ids only. Answers how many summaries were written.
 */
export async function runDigestSweep(
  core: Pick<Core, "db" | "audit" | "log" | "realtime" | "notices">,
): Promise<number> {
  const due = await core.db.pool.query<{ organization_id: string; user_id: string; local_date: string }>(
    "select organization_id, user_id, local_date::text as local_date from app.due_notice_digests($1)",
    [SWEEP_BATCH],
  );
  let written = 0;
  for (const row of due.rows) {
    try {
      const digest = await core.db.withTenant(
        { organizationId: row.organization_id, userId: row.user_id },
        (tx) => composeDigest(tx, core, { userId: row.user_id, localDate: row.local_date }),
      );
      if (digest) written++;
    } catch (err) {
      core.log.warn(
        { organizationId: row.organization_id, userId: row.user_id, err: { name: (err as Error)?.name } },
        "notice digest failed",
      );
    }
  }
  return written;
}

/**
 * The daily `notice.purge` (empty payload; D-07): done notices are kept `NOTICE_LIMITS.doneRetentionDays` days, then
 * deleted across organizations by the purge function (SECURITY DEFINER; open, seen and snoozed notices are never
 * touched), a page at a time while a page comes back full, for at most `PURGE_ROUNDS` rounds. Answers how many went.
 */
export async function runPurge(core: Pick<Core, "db">): Promise<number> {
  let purged = 0;
  for (let round = 0; round < PURGE_ROUNDS; round++) {
    const res = await core.db.pool.query<{ n: number }>("select app.purge_done_notices($1) as n", [
      PURGE_BATCH,
    ]);
    const n = Number(res.rows[0]?.n ?? 0);
    purged += n;
    if (n < PURGE_BATCH) break;
  }
  return purged;
}

/** The same interval is used for the historical list, count and body. */
function digestWindow(owner: SQL, at: SQL) {
  return sql`n.user_id=${owner} and n.silent and n.created_at<${at}
   and (n.done_at is null or n.done_at>${at})
   and n.created_at>coalesce((select max(p.created_at) from app.notices p where p.user_id=${owner} and p.kind='digest.daily' and p.created_at<${at}),${at}-interval '24 hours')`;
}

/** Scope the query before pagination, counts, updates and delayed delivery.
 * A legacy digest without session notices retains its existing behavior. */
export async function noticeScope(tx: Tx, perms: PermissionService) {
  const sources = await currentFollowSources(tx, perms);
  const window = digestWindow(sql`${notices.userId}`, sql`${notices.createdAt}`);
  const visible = sql`case when ${notices.kind}='work_session.follow' then ${notices.id} in (${sources})
    when ${notices.kind}='digest.daily' then
      not exists(select from app.notices n where ${window} and n.kind='work_session.follow')
      or exists(select from app.notices n where ${window} and (n.kind<>'work_session.follow' or n.id in (${sources})))
    else true end`;
  return { sources, visible };
}

/** A legacy digest is denormalized text with no per-line permission data.
 * Rebuild the owner's summary in one query using the same window. Restored
 * old data never shows a lost integration's label or a dead destination. */
export async function projectDigestBodies(
  tx: Tx,
  rows: readonly (typeof notices.$inferSelect)[],
  sources: SQL,
) {
  const result = new Map<string, { title: string; body: string }>();
  const { userId } = tenantOf(tx);
  if (!rows.length || !userId) return result;
  const data = await tx.execute<{
    id: string;
    kind: typeof notices.$inferSelect.kind;
    title: string;
    total: number;
  }>(sql`
 select d.id,x.kind,x.title,x.total from app.notices d cross join lateral(
   select n.kind,n.title,count(*) over()::int as total from app.notices n
   where ${digestWindow(sql`d.user_id`, sql`d.created_at`)}
      and (n.kind<>'work_session.follow' or n.id in (${sources}))
   order by n.created_at desc,n.id desc limit ${DIGEST_LINES}
 ) x where d.user_id=${userId} and d.id in (${sql.join(
   rows.map((r) => sql`${r.id}::uuid`),
   sql`, `,
 )})`);
  for (const d of rows) {
    const lines = data.rows.filter((r) => r.id === d.id);
    const total = lines[0]?.total;
    if (total)
      result.set(d.id, {
        title: composeNoticeTitle("digest.daily", { count: total }),
        body: digestBody(
          lines.map((line) => (isFailure(line.kind) ? BACKGROUND_ATTENTION : line.title)),
          total,
        ),
      });
  }
  return result;
}
