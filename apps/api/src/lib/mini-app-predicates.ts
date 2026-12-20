import {
  miniAppLimits as limits,
  type MiniAppCollection,
  type MiniAppField,
  MiniAppQuery,
  matchesAppField,
} from "@ocw/contracts";
import { type SQL, sql } from "drizzle-orm";
import { notFound } from "./errors";

const unavailable = () => notFound("Mini app unavailable", "mini_app_unavailable");

import { appHash } from "./mini-app-hash";

const comparison = { lt: sql`<`, gt: sql`>`, lte: sql`<=`, gte: sql`>=`, eq: sql`=` };
function fieldOf(c: MiniAppCollection, id: string) {
  const f = c.fields.find((field) => field.id === id);
  if (!f) throw unavailable();
  return f;
}

// Field names and values are always parameters. The only expression choices are the reviewed field type
// and the closed operation set. Both stored documents and submissions use the fixed relation alias d.
function value(f: MiniAppField) {
  if (f.type === "number") return sql`(d.body->>${f.id}::text)::numeric`;
  if (f.type === "boolean") return sql`(d.body->>${f.id}::text)::boolean`;
  return sql`(d.body->>${f.id}::text) collate "C"`;
}

export function planMiniAppQuery(
  c: MiniAppCollection,
  input: unknown,
  action: "get" | "query" | "export" = "query",
) {
  const parsed = MiniAppQuery.safeParse(input);
  if (!parsed.success || !c.operations.includes(action)) throw unavailable();
  const query = parsed.data;
  if (query.count && !c.operations.includes("count")) throw unavailable();
  const fields = query.fields ?? c.fields.map((f) => f.id);
  for (const field of fields) fieldOf(c, field);
  const predicates: SQL[] = [];
  for (const p of query.where ?? []) {
    const f = fieldOf(c, p.field);
    if (p.op === "missing") {
      predicates.push(sql`not (d.body ? ${f.id}::text)`);
      continue;
    }
    if (p.op === "month") {
      if (f.type !== "date" || p.value.startsWith("0000-")) throw unavailable();
      predicates.push(sql`left(${value(f)},7)=${p.value}`);
      continue;
    }
    if (!matchesAppField(f, p.value) || (p.op !== "eq" && (f.type === "boolean" || f.type === "choice")))
      throw unavailable();
    predicates.push(sql`${value(f)} ${comparison[p.op]} ${p.value}`);
  }
  const sort = query.sort;
  const order = sort
    ? sql`${value(fieldOf(c, sort.field))} ${sort.direction === "asc" ? sql`asc` : sql`desc`} nulls last,d.id asc`
    : sql`d.id asc`;
  const where = predicates.length ? sql.join(predicates, sql` and `) : sql`true`;
  const limit = query.limit ?? limits.pageRows;
  const fingerprint = appHash("query", {
    action,
    alias: c.alias,
    fields,
    sort: sort ?? null,
    where: query.where ?? [],
    count: query.count ?? false,
  });
  return {
    query,
    fields,
    order,
    where,
    limit,
    count: query.count ?? false,
    cursor: query.cursor,
    fingerprint,
  };
}
export type AppQueryPlan = ReturnType<typeof planMiniAppQuery>;
