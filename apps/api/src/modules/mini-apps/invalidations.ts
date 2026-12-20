import { type MiniAppTarget, topic } from "@ocw/contracts";
import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import { type OrganizationAccessChange, orgResource } from "../organization";
import type { MiniApps } from "./context";
import type { AuthorityChange } from "./lifecycle";

/** A shared lock covers issuance only. A concurrent organization change either precedes
 * the authority read or observes the just-issued mount, including permission changes without a grant edit. */
export async function lockIssuance(tx: Tx, exclusive = false) {
  const key = "mini-app-issuance:" + tenantOf(tx).organizationId;
  if (exclusive) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
  else await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended(${key},0))`);
}

async function recheckAudience(tx: Tx, ctx: MiniApps, change: OrganizationAccessChange) {
  if ("userId" in change) return null;
  const { rows } = await tx.execute<{ needed: boolean }>(sql`select app.has_mini_app_dependents() as needed`);
  if (!rows[0]?.needed) return null;
  return ctx.perms.usersAllowed(tx, {
    candidates: "members",
    permission: "mini_app.use",
    resourceFor: orgResource,
  });
}

/** Queue only opaque topics for which the database observed a terminal transition.
 * Organization changes already have an invalidator, which also runs on the other API replicas. */
export async function invalidateMiniAppMounts(tx: Tx, ctx: MiniApps, change: AuthorityChange) {
  const app = "appId" in change;
  const target: MiniAppTarget | undefined = app ? change.target : undefined;
  const kind = app ? (target?.kind ?? "app") : "userId" in change ? "member" : "policy";
  const id = app ? change.appId : "userId" in change ? change.userId : null;
  const allowed = app ? null : await recheckAudience(tx, ctx, change);
  const { rows } = await tx.execute<{ mount_id: string }>(sql`
    select mount_id from app.retire_mini_app_mounts(${kind},${id}::uuid,${target?.id ?? null}::uuid,
      ${allowed ? sql`array(select jsonb_array_elements_text(${JSON.stringify(allowed)}::jsonb)::uuid)` : sql`null::uuid[]`})
  `);
  if (!app && !("userId" in change)) await recheckBoardDependencies(tx, ctx);
  if (app && rows.length)
    ctx.core.realtime.invalidateAfterCommit(
      tx,
      rows.map((row) => topic("map", row.mount_id)),
    );
}

import { EventTypes } from "@ocw/contracts";
import { type MiniAppBoardChange, miniAppBoardAudience } from "../chat";

/** Chat only reports the changed keys. The database resolves active, granted,
 * subscribed bindings before the live resolver and before taking any map stream lock. */
export async function onMiniAppBoardChange(tx: Tx, ctx: MiniApps, change: MiniAppBoardChange) {
  const { channelId, kind } = change;
  if (kind === "policy") return recheckBoardDependencies(tx, ctx, channelId);
  if (kind === "fields" && !change.fields.length) return;
  const { rows } = await tx.execute<{ mount_id: string; user_id: string | null }>(sql`
    select mount_id,user_id from app.mini_app_board_watchers(
      ${channelId}::uuid,${kind},${JSON.stringify(kind === "fields" ? change.fields : [])}::jsonb,
      ${kind === "access" ? (change.userId ?? null) : null}::uuid,${kind === "destination" ? change.defaultColumn : null}::uuid)
  `);
  if (!rows.length) return;
  if (kind === "access" || kind === "destination") {
    ctx.core.realtime.invalidateAfterCommit(
      tx,
      rows.map((m) => topic("map", m.mount_id)),
    );
    return;
  }
  const candidates = Array.from(new Set(rows.flatMap((r) => (r.user_id ? [r.user_id] : []))));
  const { read: allowed } = await miniAppBoardAudience(tx, ctx.perms, channelId, candidates);
  const topics = rows
    .filter((r) => r.user_id && allowed.has(r.user_id))
    .map((m) => topic("map", m.mount_id))
    .sort();
  await ctx.core.realtime.lockStreams(tx, topics);
  for (const name of topics)
    await ctx.core.realtime.appendEvent(tx, name, EventTypes.miniAppChanged, { kind: "refresh" });
}

async function recheckBoardDependencies(tx: Tx, ctx: MiniApps, source?: string) {
  const { rows } = await tx.execute<{
    mount_id: string;
    channel_id: string;
    user_id: string;
    writable: boolean;
  }>(sql`
    select * from app.mini_app_board_dependents(${source ?? null}::uuid)
  `);
  const retired = new Set<string>();
  for (const [channelId, targets] of Map.groupBy(rows, (row) => row.channel_id)) {
    const ids = Array.from(new Set(targets.map((r) => r.user_id)));
    const { read, write } = await miniAppBoardAudience(tx, ctx.perms, channelId, ids);
    for (const item of targets)
      if (!read.has(item.user_id) || (item.writable && !write.has(item.user_id))) retired.add(item.mount_id);
  }
  if (!retired.size) return;
  const result = await tx.execute<{ mount_id: string }>(sql`
    select mount_id from app.retire_mini_app_mounts('boards',null,null,
      array(select jsonb_array_elements_text(${JSON.stringify([...retired])}::jsonb)::uuid))
  `);
  ctx.core.realtime.invalidateAfterCommit(
    tx,
    result.rows.map((row) => topic("map", row.mount_id)),
  );
}
