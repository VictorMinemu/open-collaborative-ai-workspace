import {
  APP_REVIEW_LIMITS,
  type AppCollection,
  type AppReviewSettings,
  type AppWorkState,
} from "@ocw/contracts";
import { appRows, type appWork, appWorkRows, type Tx, tenantOf } from "@ocw/db";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { sha256Hex } from "../../lib/crypto";
import { type Apps, rowChanged } from "../apps";

export type Work = typeof appWork.$inferSelect;
type Row = typeof appRows.$inferSelect;

/** Of a work somebody still has to finish. Its rows are not read again meanwhile. */
export const OPEN = ["queued", "running", "ready", "told", "started"] as const;

/** What people write, as opposed to what they pick: moving a card to another column is not news. */
const WORDS = new Set(["text", "long_text", "link", "json", "files"]);

/** Of an entry that was forgotten: no words have it. */
const NOTHING = "0".repeat(64);

function wordsOf(collection: AppCollection, row: Pick<Row, "values">): string {
  const written = collection.fields.filter((f) => WORDS.has(f.type));
  const values = row.values as Record<string, unknown>;
  const kept = (written.length ? written : collection.fields).map((f) => [f.key, values[f.key] ?? null]);
  return sha256Hex(JSON.stringify(kept));
}

/** A row's name in a prompt. The end of a UUID is random in every version. */
export const labelOf = (id: string) => id.replaceAll("-", "").slice(-8).toLowerCase();

/** One row as the session reads it. People are left out, files are counted. */
export function entryOf(collection: AppCollection, row: Pick<Row, "id" | "values" | "createdAt">): string {
  const values = row.values as Record<string, unknown>;
  const said: Record<string, unknown> = {
    id: labelOf(row.id),
    written: new Date(row.createdAt).toISOString().slice(0, 10),
  };
  for (const f of collection.fields) {
    const v = values[f.key];
    if (v === undefined || v === null || v === "" || f.type === "person") continue;
    said[f.label] = f.type === "files" ? `${Array.isArray(v) ? v.length : 1} attached, not shown here` : v;
  }
  const text = JSON.stringify(said);
  const max = APP_REVIEW_LIMITS.rowChars;
  return text.length > max ? `${text.slice(0, max - 2)}…}` : text;
}

const PAGE = 500;

/**
 * The rows nobody looked at yet, and those whose words changed since, oldest first. A row that only moved is remembered
 * as it is now, so it is not weighed again tomorrow.
 */
export async function freshRows(tx: Tx, s: AppReviewSettings, collection: AppCollection, max: number) {
  const fresh: Row[] = [];
  for (;;) {
    const found = await tx
      .select({ row: appRows, seen: appWorkRows.seen })
      .from(appRows)
      .leftJoin(appWorkRows, eq(appWorkRows.rowId, appRows.id))
      .where(
        and(
          eq(appRows.appId, s.appId),
          eq(appRows.collection, collection.key),
          isNull(appRows.deletedAt),
          sql`(${appWorkRows.rowId} is null or (${appWorkRows.version}<>${appRows.version}
            and (${appWorkRows.state} is null or ${appWorkRows.state} in ('done','discarded'))
            and not exists (select from app.app_work w where w.id=${appWorkRows.workId} and w.kind='item'
              and w.state in ${sql`(${sql.join(
                OPEN.map((o) => sql`${o}`),
                sql`,`,
              )})`})))`,
        ),
      )
      .orderBy(asc(appRows.createdAt), asc(appRows.id))
      .limit(PAGE);
    const moved = found.filter((f) => f.seen === wordsOf(collection, f.row)).map((f) => f.row.id);
    if (moved.length)
      await tx.execute(sql`update app.app_work_rows w set version=r.version from app.app_rows r
        where r.id=w.row_id and w.row_id in (${sql.join(
          moved.map((id) => sql`${id}::uuid`),
          sql`,`,
        )})`);
    fresh.push(...found.filter((f) => !moved.includes(f.row.id)).map((f) => f.row));
    // A page of rows that only moved hides the ones behind it.
    if (found.length < PAGE || fresh.length) return fresh.slice(0, max);
  }
}

/** Taken into a night: whatever its reading makes of them, they were looked at. */
export async function takeRows(tx: Tx, night: Work, collection: AppCollection, rows: readonly Row[]) {
  if (!rows.length) return;
  await tx
    .insert(appWorkRows)
    .values(
      rows.map((r) => ({
        organizationId: night.organizationId,
        appId: night.appId,
        rowId: r.id,
        collection: collection.key,
        workId: night.id,
        seen: wordsOf(collection, r),
        version: r.version,
      })),
    )
    .onConflictDoUpdate({
      target: appWorkRows.rowId,
      set: {
        workId: night.id,
        seen: sql`excluded.seen`,
        version: sql`excluded.version`,
        state: null,
        sessionId: null,
        updatedAt: sql`now()`,
      },
    });
}

/** Nobody got to read them, so the next night does. */
export async function forgetRows(tx: Tx, workId: string) {
  await tx
    .update(appWorkRows)
    .set({ seen: NOTHING, version: 0, state: null, sessionId: null, updatedAt: sql`now()` })
    .where(eq(appWorkRows.workId, workId));
}

export const rowsOf = (tx: Tx, workId: string) =>
  tx
    .select({ row: appRows })
    .from(appWorkRows)
    .innerJoin(appRows, eq(appRows.id, appWorkRows.rowId))
    .where(and(eq(appWorkRows.workId, workId), isNull(appRows.deletedAt)))
    .orderBy(asc(appRows.createdAt), asc(appRows.id))
    .then((all) => all.map((a) => a.row));

export async function moveRows(tx: Tx, to: Pick<Work, "id">, rowIds: readonly string[]) {
  if (!rowIds.length) return;
  await tx
    .update(appWorkRows)
    .set({ workId: to.id, updatedAt: sql`now()` })
    .where(inArray(appWorkRows.rowId, [...rowIds]));
}

/** What the rows of a work say about it, for everybody who reads them. */
export async function markRows(
  tx: Tx,
  apps: Apps,
  collection: AppCollection | null,
  work: Pick<Work, "id" | "appId">,
  state: AppWorkState | null,
  sessionId: string | null = null,
) {
  await tx
    .update(appWorkRows)
    .set({ state, sessionId, updatedAt: sql`now()` })
    .where(eq(appWorkRows.workId, work.id));
  if (!collection) return;
  const authors = await tx
    .selectDistinct({ id: appRows.authorId })
    .from(appWorkRows)
    .innerJoin(appRows, eq(appRows.id, appWorkRows.rowId))
    .where(eq(appWorkRows.workId, work.id));
  for (const { id } of authors) await rowChanged(tx, apps, work.appId, collection, id);
}

/** One step at a time for one person's review of one app. */
export async function holdReview(tx: Tx, appId: string) {
  const { organizationId, userId } = tenantOf(tx);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`app_review:${organizationId}:${userId}:${appId}`},0))`,
  );
}
