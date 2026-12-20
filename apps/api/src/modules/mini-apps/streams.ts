import { EventTypes, MiniAppChanged, type MiniAppCollection } from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { sql } from "drizzle-orm";
import { orgResource } from "../organization";
import type { MiniApps } from "./context";
import { mountTopic, verifyMount } from "./mounts";

export function registerAppStreams(ctx: MiniApps) {
  const { db, realtime } = ctx.core;
  realtime.registerTopicAuthorizer("map", async (auth, id) =>
    db.withTenant(auth, async (tx) => {
      await verifyMount(tx, ctx, auth, id);
      return true;
    }),
  );
  realtime.registerReplayGuard("map", async (tx, tenant, id) => {
    if (!tenant.userId) return false;
    await verifyMount(tx, ctx, { ...tenant, userId: tenant.userId }, id);
    return true;
  });
  realtime.registerReplayMapper("map", (type, data) => {
    if (type !== EventTypes.miniAppChanged) throw new Error("Unsupported mini app event");
    return MiniAppChanged.parse(data);
  });
}

/** The lookup exposes only authorized mount and actor ids. Apply live resolver rules to this
 * bounded set before locking the final, lexically ordered mount streams. */
export async function notifyDocumentChange(tx: Tx, ctx: MiniApps, appId: string, c: MiniAppCollection) {
  const { rows } = await tx.execute<{ mount_id: string; user_id: string }>(sql`
    select mount_id,user_id from app.mini_app_watchers(${appId}::uuid,${c.id}::uuid,${c.alias})
  `);
  if (!rows.length) return;
  const candidates = Array.from(new Set(rows.map((row) => row.user_id)));
  const allowed = new Set(
    await ctx.perms.usersAllowed(tx, { candidates, permission: "mini_app.use", resourceFor: orgResource }),
  );
  const topics = rows
    .filter((row) => allowed.has(row.user_id))
    .map((row) => mountTopic(row.mount_id))
    .sort();
  await ctx.core.realtime.lockStreams(tx, topics);
  for (const topic of topics)
    await ctx.core.realtime.appendEvent(tx, topic, EventTypes.miniAppChanged, { kind: "refresh" });
}
