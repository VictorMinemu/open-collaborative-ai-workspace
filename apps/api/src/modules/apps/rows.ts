import {
  APP_LIMITS,
  type AppCollection,
  type AppFieldType,
  type AppFilter,
  type AppQuery,
  type AppRow,
  type AppRowCreate,
  type AppRowPage,
  type AppSummary,
  type AppSummaryQuery,
  type AppValues,
  type AppValuesInput,
  appQueryProblems,
  canEditApp,
  checkAppValues,
  Id,
  readAppValues,
} from "@ocw/contracts";
import { appRows, appWorkRows, type Tx, workSessions } from "@ocw/db";
import { and, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import { conflict, HttpError } from "../../lib/errors";
import { type AppActor, type Apps, auditActor, invalid, noRight, noRow } from "./context";
import { filesOf, keepFiles } from "./files";
import { rowChanged } from "./live";
import { collectionOf, type OpenApp, people, trying, violated } from "./store";

type Stored = typeof appRows.$inferSelect;

/** What the caller may do with one row. The row policies hold the same rule. */
function canChange(collection: AppCollection, role: string, mine: boolean) {
  if (role === "view") return false;
  const editor = canEditApp(role);
  switch (collection.changes) {
    case "everyone":
      return true;
    case "author":
      return mine;
    case "editors":
      return editor;
    case "author_and_editors":
      return mine || editor;
  }
}

function view(open: OpenApp, collection: AppCollection, userId: string, row: Stored): AppRow {
  return {
    id: row.id,
    version: row.version,
    values: readAppValues(collection, row.values as Record<string, unknown>),
    author: row.authorId,
    createdAt: new Date(row.createdAt).toISOString(),
    updatedAt: new Date(row.updatedAt).toISOString(),
    canChange: canChange(collection, open.role, row.authorId === userId),
    work: null,
  };
}

/** What a review does about each row. Its session only for whoever may open it: the join goes through their own policies. */
async function withWork(tx: Tx, rows: AppRow[]): Promise<AppRow[]> {
  if (!rows.length) return rows;
  const found = await tx
    .select({ id: appWorkRows.rowId, state: appWorkRows.state, session: workSessions.id })
    .from(appWorkRows)
    .leftJoin(workSessions, eq(workSessions.id, appWorkRows.sessionId))
    .where(
      and(
        inArray(
          appWorkRows.rowId,
          rows.map((r) => r.id),
        ),
        isNotNull(appWorkRows.state),
      ),
    );
  const work = new Map(found.map(({ id, state, session }) => [id, { state, session }]));
  return rows.map((r) => ({ ...r, work: work.get(r.id) ?? null }));
}
const withItsWork = async (tx: Tx, row: AppRow): Promise<AppRow> => (await withWork(tx, [row]))[0] ?? row;

const like = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

/** A field as text, typed by its declaration. Keys and values travel as parameters. */
function column(collection: AppCollection, key: string): { type: AppFieldType | "moment"; expr: SQL } {
  if (key === "created_at") return { type: "moment", expr: sql`${appRows.createdAt}` };
  if (key === "updated_at") return { type: "moment", expr: sql`${appRows.updatedAt}` };
  if (key === "author") return { type: "person", expr: sql`${appRows.authorId}::text` };
  const field = collection.fields.find((f) => f.key === key)!;
  const text = sql`(${appRows.values}->>${key}::text)`;
  if (field.type === "number")
    return {
      type: "number",
      expr: sql`(case when jsonb_typeof(${appRows.values}->${key}::text)='number' then ${text}::numeric end)`,
    };
  return { type: field.type, expr: text };
}

function comparable(type: AppFieldType | "moment", filter: AppFilter, value: unknown): SQL {
  const wrong = (need: string) => invalid([`"${filter.field}" is compared with ${need}`]);
  if (type === "number") {
    const n = typeof value === "number" ? value : Number.NaN;
    if (!Number.isFinite(n)) throw wrong("a number");
    return sql`${n}::numeric`;
  }
  if (type === "moment" || type === "datetime") {
    const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
    if (Number.isNaN(at)) throw wrong("a time such as 2027-01-31T09:30:00Z");
    const iso = new Date(at).toISOString();
    return type === "moment" ? sql`${iso}::timestamptz` : sql`${iso}::text`;
  }
  return sql`${String(value)}::text`;
}

function condition(collection: AppCollection, filter: AppFilter): SQL {
  const { type, expr } = column(collection, filter.field);
  const { op, value } = filter;
  const list = type === "choices";
  const has = (v: unknown) =>
    sql`coalesce(${appRows.values}->${filter.field}::text,'[]'::jsonb) ? ${String(v)}::text`;
  const right = (v: unknown) => comparable(type, filter, v);
  switch (op) {
    case "empty":
      return list ? sql`coalesce(${expr},'[]')='[]'` : sql`coalesce(${expr}::text,'')=''`;
    case "not_empty":
      return list ? sql`coalesce(${expr},'[]')<>'[]'` : sql`coalesce(${expr}::text,'')<>''`;
    case "eq":
      return list ? has(value) : sql`${expr}=${right(value)}`;
    case "ne":
      return list ? sql`not (${has(value)})` : sql`${expr} is distinct from ${right(value)}`;
    case "in": {
      const values = value as unknown[];
      if (!values.length) return sql`false`;
      return sql`(${sql.join(
        values.map((v) => (list ? has(v) : sql`${expr}=${right(v)}`)),
        sql` or `,
      )})`;
    }
    case "contains":
      return list ? has(value) : sql`${expr}::text ilike ${like(String(value))}`;
    case "lt":
      return sql`${expr}<${right(value)}`;
    case "lte":
      return sql`${expr}<=${right(value)}`;
    case "gt":
      return sql`${expr}>${right(value)}`;
    case "gte":
      return sql`${expr}>=${right(value)}`;
  }
}

function matching(open: OpenApp, collection: AppCollection, query: AppQuery | AppSummaryQuery) {
  const problems = appQueryProblems(collection, query);
  if (problems.length) throw invalid(problems);
  return and(
    eq(appRows.appId, open.app.id),
    eq(appRows.collection, collection.key),
    isNull(appRows.deletedAt),
    ...query.where.map((f) => condition(collection, f)),
    // Only the fields the app has now: a removed field keeps its value, and nobody is shown it.
    query.search
      ? sql`exists (select from jsonb_each_text(${appRows.values}) t where t.value ilike ${like(query.search)}
          and t.key in (${sql.join(
            collection.fields.map((f) => sql`${f.key}`),
            sql`,`,
          )}))`
      : undefined,
  );
}

function ordering(collection: AppCollection, sort: AppQuery["sort"]): SQL[] {
  const by = sort.map(({ field, dir }) => {
    const { expr } = column(collection, field);
    // Choices sort in the order the app lists them: low, medium, high.
    const choices = collection.fields.find((f) => f.key === field && f.type === "choice")?.choices;
    const key = choices
      ? sql`array_position(array[${sql.join(
          choices.map((c) => sql`${c}::text`),
          sql`,`,
        )}],${expr})`
      : expr;
    return dir === "desc" ? sql`${key} desc nulls last` : sql`${key} asc nulls last`;
  });
  return [...by, sql`${appRows.createdAt} desc`, sql`${appRows.id} desc`];
}

/** The people a page names: authors and person fields. */
async function named(tx: Tx, collection: AppCollection, rows: readonly AppRow[]) {
  const fields = collection.fields.filter((f) => f.type === "person").map((f) => f.key);
  const ids = rows.flatMap((r) => [r.author, ...fields.map((f) => r.values[f])]);
  return [
    ...(
      await people(
        tx,
        ids.filter((v): v is string => typeof v === "string"),
      )
    ).values(),
  ];
}

export async function queryRows(tx: Tx, open: OpenApp, userId: string, query: AppQuery): Promise<AppRowPage> {
  const collection = collectionOf(open, query.collection);
  const where = matching(open, collection, query);
  const found = await tx
    .select()
    .from(appRows)
    .where(where)
    .orderBy(...ordering(collection, query.sort))
    .limit(query.limit)
    .offset(query.offset);
  let total = query.offset + found.length;
  if (found.length === query.limit || (found.length === 0 && query.offset > 0)) {
    const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(appRows).where(where);
    total = count?.n ?? 0;
  }
  const rows = await withWork(
    tx,
    found.map((r) => view(open, collection, userId, r)),
  );
  return {
    rows,
    total,
    people: await named(tx, collection, rows),
    files: await filesOf(tx, open.app.id, rows),
  };
}

export async function summarize(tx: Tx, open: OpenApp, query: AppSummaryQuery): Promise<AppSummary> {
  const collection = collectionOf(open, query.collection);
  const where = matching(open, collection, query);
  const sum = query.sum ? column(collection, query.sum).expr : null;
  const several = collection.fields.some((f) => f.key === query.by && f.type === "choices");
  // A row with two tags counts in both.
  const key = !query.by
    ? sql`null::text`
    : several
      ? sql`tag.value`
      : sql`${column(collection, query.by).expr}::text`;
  const { rows } = await tx.execute(sql`
    select ${key} as key, count(*)::int as count, ${sum ? sql`coalesce(sum(${sum}),0)::float8` : sql`null::float8`} as sum
      from ${appRows}
      ${several ? sql`left join lateral jsonb_array_elements_text(${appRows.values}->${query.by}::text) tag(value) on true` : sql``}
     where ${where} group by 1 order by 2 desc, 1 limit ${APP_LIMITS.groups}`);
  return {
    groups: rows.map((r) => ({
      key: r.key,
      count: Number(r.count),
      sum: r.sum === null ? null : Number(r.sum),
    })),
  };
}

async function stored(tx: Tx, open: OpenApp, id: string, deleted = false) {
  const gone = deleted
    ? sql`${appRows.deletedAt} > now() - make_interval(days => ${APP_LIMITS.restoreDays})`
    : isNull(appRows.deletedAt);
  const [row] = await tx
    .select()
    .from(appRows)
    .where(and(eq(appRows.appId, open.app.id), eq(appRows.id, id), gone));
  if (!row) throw noRow();
  return { row, collection: collectionOf(open, row.collection) };
}

export async function getRow(
  tx: Tx,
  open: OpenApp,
  userId: string,
  collection: string,
  id: string,
): Promise<AppRowPage> {
  const spec = collectionOf(open, collection);
  if (!Id.safeParse(id).success) return { rows: [], total: 0, people: [], files: [] };
  const [row] = await tx
    .select()
    .from(appRows)
    .where(
      and(
        eq(appRows.appId, open.app.id),
        eq(appRows.collection, collection),
        eq(appRows.id, id),
        isNull(appRows.deletedAt),
      ),
    );
  const rows = row ? [await withItsWork(tx, view(open, spec, userId, row))] : [];
  return {
    rows,
    total: rows.length,
    people: await named(tx, spec, rows),
    files: await filesOf(tx, open.app.id, rows),
  };
}

const LIMITS: Record<string, string> = {
  app_usage_ck: "This app is full: 50,000 rows or 256 MB. Delete rows first.",
  app_rows_ck: "This row is larger than 64 KB.",
};
/** A limit the database holds, as a sentence. */
async function bounded<T>(tx: Tx, write: (sp: Tx) => Promise<T>): Promise<T> {
  try {
    return await trying(tx, write);
  } catch (error) {
    const message = LIMITS[violated(error) ?? ""];
    if (message) throw new HttpError(409, "app_limit", message);
    throw error;
  }
}

async function agentAudit(tx: Tx, ctx: Apps, actor: AppActor, action: string, row: Stored) {
  // A person's own adds and edits are on the row itself. What an agent does, and what disappears, is audited.
  if (!actor.agentId && action !== "app.row_removed") return;
  await ctx.core.audit.record(tx, {
    action,
    resourceType: "app_row",
    resourceId: row.id,
    ...auditActor(actor),
    metadata: { appId: row.appId, collection: row.collection, version: row.version },
  });
}

export async function addRow(tx: Tx, ctx: Apps, actor: AppActor, open: OpenApp, input: AppRowCreate) {
  const collection = collectionOf(open, input.collection);
  if (open.role === "view" || (collection.adds === "editors" && !canEditApp(open.role)))
    throw noRight(open.role);
  const checked = checkAppValues(collection, input.values);
  if (!checked.ok) throw invalid(checked.problems);
  if (input.id) {
    // The same request again, after a lost answer.
    const [again] = await tx
      .select()
      .from(appRows)
      .where(and(eq(appRows.id, input.id), eq(appRows.authorId, actor.userId)));
    if (again?.appId === open.app.id && again.collection === collection.key)
      return view(open, collection, actor.userId, again);
  }
  const [row] = await bounded(tx, (sp) =>
    sp
      .insert(appRows)
      .values({
        organizationId: actor.organizationId,
        appId: open.app.id,
        collection: collection.key,
        ...(input.id ? { id: input.id } : {}),
        authorId: actor.userId,
        agentId: actor.agentId ?? null,
        updatedBy: actor.userId,
        values: checked.values,
      })
      .onConflictDoNothing()
      .returning(),
  );
  if (!row) throw conflict("This row already exists.", "app_row_exists");
  await keepFiles(tx, collection, row);
  await agentAudit(tx, ctx, actor, "app.row_added", row);
  await rowChanged(tx, ctx, open.app.id, collection, row.authorId);
  return view(open, collection, actor.userId, row);
}

async function write(
  tx: Tx,
  ctx: Apps,
  actor: AppActor,
  open: OpenApp,
  id: string,
  version: number,
  change: (row: Stored, collection: AppCollection) => { values?: AppValues; deletedAt?: SQL | null },
  action: string,
  deleted = false,
) {
  const { row, collection } = await stored(tx, open, id, deleted);
  if (!canChange(collection, open.role, row.authorId === actor.userId)) throw noRight(open.role);
  const changed = () =>
    conflict(
      "Somebody changed this row meanwhile. Look at it again and repeat your change.",
      "app_row_changed",
    );
  if (row.version !== version) throw changed();
  const [after] = await bounded(tx, (sp) =>
    sp
      .update(appRows)
      .set({
        ...change(row, collection),
        version: version + 1,
        updatedAt: sql`now()`,
        updatedBy: actor.userId,
      })
      .where(and(eq(appRows.id, id), eq(appRows.version, version)))
      .returning(),
  );
  if (!after) throw changed();
  await keepFiles(tx, collection, after, row.values as AppValues);
  await agentAudit(tx, ctx, actor, action, after);
  await rowChanged(tx, ctx, open.app.id, collection, after.authorId);
  return withItsWork(tx, view(open, collection, actor.userId, after));
}

export const updateRow = (
  tx: Tx,
  ctx: Apps,
  actor: AppActor,
  open: OpenApp,
  id: string,
  input: { version: number; values: AppValuesInput },
) =>
  write(
    tx,
    ctx,
    actor,
    open,
    id,
    input.version,
    (row, collection) => {
      const checked = checkAppValues(collection, input.values, row.values as AppValues);
      if (!checked.ok) throw invalid(checked.problems);
      return { values: checked.values };
    },
    "app.row_changed",
  );

/** Out of sight now, gone after 30 days. */
export const removeRow = (tx: Tx, ctx: Apps, actor: AppActor, open: OpenApp, id: string, version: number) =>
  write(tx, ctx, actor, open, id, version, () => ({ deletedAt: sql`now()` }), "app.row_removed");

export const restoreRow = (tx: Tx, ctx: Apps, actor: AppActor, open: OpenApp, id: string, version: number) =>
  write(tx, ctx, actor, open, id, version, () => ({ deletedAt: null }), "app.row_restored", true);
