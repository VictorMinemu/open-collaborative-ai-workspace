import type { MiniAppGrant } from "@ocw/contracts";
import { miniAppGrants as grants, miniAppRights as rights, type Tx } from "@ocw/db";
import { and, asc, eq, sql } from "drizzle-orm";
export type StoredGrant = MiniAppGrant & { grantId: string };

export async function appGrants(tx: Tx, appId: string, all = false) {
  const rows = await tx
    .select({ grant: grants, right: rights })
    .from(grants)
    .leftJoin(rights, and(eq(rights.appId, grants.appId), eq(rights.grantId, grants.id)))
    .where(
      and(
        eq(grants.appId, appId),
        all
          ? sql`app.mini_app_actor(true) is not null`
          : sql`app.mini_app_target(${grants.targetKind},${grants.targetId})`,
      ),
    )
    .orderBy(asc(grants.id), asc(rights.collectionId));
  const result = new Map<string, StoredGrant>();
  for (const { grant: g, right: r } of rows) {
    const entry: StoredGrant = result.get(g.id) ?? {
      grantId: g.id,
      target: { kind: g.targetKind, id: g.targetId },
      open: true,
      collections: [],
    };
    if (r)
      entry.collections.push({
        id: r.collectionId,
        read: true,
        write: r.canWrite,
        export: r.canExport,
        recipient: r.recipient,
      });
    result.set(g.id, entry);
  }
  return Array.from(result.values());
}
