import {
  checkedAppRow,
  miniAppLimits as limits,
  type MiniAppCollection,
  MiniAppPage,
  MiniAppRead,
  type MiniAppRow,
  type MiniAppScope,
  type MiniAppValues,
  miniAppBytes,
} from "@ocw/contracts";
import { miniAppMounts, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { readMiniAppBoard } from "../chat";
import { activeCollection, lockApp, type MiniAppAccess, resolveMiniAppAccess } from "./access";
import type { MiniAppActor } from "./authority";
import { boardContext, boardOf } from "./board";
import { appAudit, limit, type MiniApps, unavailable } from "./context";
import { type AppQueryPlan, issueCursor, planMiniAppQuery, readCursor } from "./query";

type RecordView = { id: string; version: number; own: boolean; body: unknown; total: number };

// A recipient must be reading from a currently verified member mount, even for an individual id.
async function recipientMount(tx: Tx, access: MiniAppAccess, mountId?: string) {
  const { sessionId } = tenantOf(tx);
  if (!mountId || !sessionId || access.actor.agentId) throw unavailable();
  const [mounted] = await tx
    .select({ id: miniAppMounts.id })
    .from(miniAppMounts)
    .where(
      and(
        eq(miniAppMounts.id, mountId),
        eq(miniAppMounts.sessionId, sessionId),
        eq(miniAppMounts.userId, access.actor.userId),
        eq(miniAppMounts.appId, access.scope.appId),
        eq(miniAppMounts.releaseId, access.scope.releaseId),
        eq(miniAppMounts.accessHash, access.accessHash),
        eq(miniAppMounts.audienceRevision, access.app.audienceRevision),
        isNull(miniAppMounts.closedAt),
        gt(miniAppMounts.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (!mounted) throw unavailable();
}

function project(c: MiniAppCollection, plan: AppQueryPlan, d: RecordView): MiniAppRow {
  const source = checkedAppRow(c, d.body);
  if (!source) throw unavailable();
  const values: MiniAppValues = {};
  for (const field of plan.fields) if (Object.hasOwn(source, field)) values[field] = source[field]!;
  return {
    id: d.id,
    version: d.version,
    own: d.own,
    untrusted: true,
    values,
    editable:
      (d.own || c.mode === "shared") && (c.operations.includes("update") || c.operations.includes("delete")),
  };
}

/** All predicates including the row rule precede the window. Rank anchors are re-read inside
 * that same authorized set, so neither a hidden value nor a hidden sort key goes on the wire. */
export async function documentPage(
  tx: Tx,
  access: MiniAppAccess,
  c: MiniAppCollection,
  plan: AppQueryPlan,
  input: { id?: string; mountId?: string } = {},
): Promise<MiniAppPage> {
  const inbox = c.source.kind === "submissions";
  if (inbox) await recipientMount(tx, access, input.mountId);
  else if (c.source.kind !== "documents") throw unavailable();
  const table = inbox ? sql`app.mini_app_submissions` : sql`app.mini_app_documents`;
  const who = access.actor.userId;
  const personal = c.mode === "personal" ? sql`d.author_id=${who}::uuid` : sql`true`;
  const owner = inbox ? sql`false` : sql`d.author_id=${who}::uuid`;
  const version = inbox ? sql`1` : sql`d.version`;
  const idClause = input.id ? sql`d.id=${input.id}::uuid` : sql`true`;
  const anchor = await readCursor(tx, access, c, plan);
  const after = anchor
    ? sql`position >= (select position from permitted where id=${anchor.id}::uuid)`
    : sql`true`;
  const result = await tx.execute<RecordView>(sql`
    with permitted as materialized (
      select d.id,${version} as version,${owner} as own,d.body,
        (count(*) over())::integer as total,row_number() over(order by ${plan.order}) as position
      from ${table} d where d.organization_id=${tenantOf(tx).organizationId}::uuid
        and d.app_id=${access.scope.appId}::uuid and d.collection_id=${c.id}::uuid
        and ${personal} and ${idClause} and ${plan.where}
    )
    select id,version,own,body,total from permitted where ${after}
      order by position limit ${plan.limit + (anchor ? 2 : 1)}
  `);
  const total = result.rows[0]?.total ?? 0;
  if (anchor) {
    const first = result.rows.shift();
    if (!first || first.id !== anchor.id) throw unavailable();
    anchor.check(first.version);
  }
  if (input.id && !result.rows.length) throw unavailable();
  const rows: MiniAppRow[] = [];
  let bytes = 128;
  for (const row of result.rows.slice(0, plan.limit)) {
    const entry = project(c, plan, row);
    bytes += miniAppBytes(JSON.stringify(entry)) + 1;
    if (bytes > limits.resultBytes) break;
    rows.push(entry);
  }
  if (!rows.length && result.rows.length) throw limit();
  const last = rows.at(-1);
  const cursor =
    last && rows.length < result.rows.length ? await issueCursor(tx, access, c, plan, last) : null;
  return MiniAppPage.parse({
    kind: "page",
    rows,
    ...(plan.count ? { count: total } : {}),
    ...(cursor ? { cursor } : {}),
  });
}

export async function projectedPage(
  tx: Tx,
  ctx: MiniApps,
  access: MiniAppAccess,
  c: MiniAppCollection,
  plan: AppQueryPlan,
  input: { id?: string; mountId?: string; exporting?: boolean } = {},
): Promise<MiniAppPage> {
  if (c.source.kind !== "board") return documentPage(tx, access, c, plan, input);
  const { original, expected } = boardOf(access, c.alias);
  const page = await readMiniAppBoard(tx, boardContext(ctx), access.actor, original, expected, {
    query: plan.query,
    anchor: await readCursor(tx, access, c, plan),
    ...(input.id ? { id: input.id } : {}),
    exporting: !!input.exporting,
    editable: c.operations.includes("update"),
  });
  const last = page.rows.at(-1);
  const cursor = last && page.more ? await issueCursor(tx, access, c, plan, last) : null;
  return MiniAppPage.parse({
    kind: "page",
    rows: page.rows,
    ...(plan.count ? { count: page.total } : {}),
    ...(cursor ? { cursor } : {}),
  });
}

export async function readCollection(
  tx: Tx,
  ctx: MiniApps,
  access: MiniAppAccess,
  call: MiniAppRead,
  mountId?: string,
) {
  const get = call.op === "ocw.db.get";
  const c = activeCollection(access, call.alias, get ? "get" : "query");
  const plan = planMiniAppQuery(
    c,
    get ? { fields: call.fields, limit: 1 } : call.query,
    get ? "get" : "query",
  );
  const page = await projectedPage(tx, ctx, access, c, plan, {
    ...(get ? { id: call.id } : {}),
    ...(mountId ? { mountId } : {}),
  });
  await appAudit(tx, ctx, access.actor, get ? "row_read" : "queried", access.scope.appId, {
    collectionId: c.id,
    releaseId: access.scope.releaseId,
  });
  return page;
}

export async function queryMiniApp(
  tx: Tx,
  ctx: MiniApps,
  actor: MiniAppActor,
  scope: MiniAppScope,
  raw: MiniAppRead,
  mountId?: string,
) {
  const call = MiniAppRead.safeParse(raw);
  if (!call.success) throw unavailable();
  await lockApp(tx, scope.appId);
  const access = await resolveMiniAppAccess(tx, ctx, actor, scope);
  return readCollection(tx, ctx, access, call.data, mountId);
}
