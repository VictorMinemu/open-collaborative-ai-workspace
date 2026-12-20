import type { MiniAppCollection } from "@ocw/contracts";
import { sql } from "drizzle-orm";
import type { AppQueryPlan } from "../../lib/mini-app-predicates";
import { unavailable } from "./context";
import { appHash } from "./mini-app-version";

export { type AppQueryPlan, planMiniAppQuery } from "../../lib/mini-app-predicates";

import { randomBytes } from "node:crypto";
import { miniAppCursors as cursors, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gt } from "drizzle-orm";
import type { MiniAppAccess } from "./access";

type Anchor = { id: string; version: number };

function cursorDigest(access: MiniAppAccess, c: MiniAppCollection, plan: AppQueryPlan, anchor: Anchor) {
  return appHash("cursor-scope", {
    app: access.scope,
    owner: access.accessHash,
    audience: access.app.audienceRevision,
    collection: c.id,
    query: plan.fingerprint,
    anchor,
  });
}

export async function issueCursor(
  tx: Tx,
  access: MiniAppAccess,
  c: MiniAppCollection,
  plan: AppQueryPlan,
  last: Anchor,
) {
  const handle = randomBytes(32).toString("base64url");
  const { appId, releaseId } = access.scope;
  await tx.insert(cursors).values({
    appId,
    releaseId,
    organizationId: tenantOf(tx).organizationId,
    userId: access.actor.userId,
    collectionId: c.id,
    handleHash: appHash("cursor", handle),
    queryHash: cursorDigest(access, c, plan, { id: last.id, version: last.version }),
    lastRowId: last.id,
    expiresAt: sql`now()+interval '5 minutes'`,
  });
  return handle;
}

export async function readCursor(tx: Tx, access: MiniAppAccess, c: MiniAppCollection, plan: AppQueryPlan) {
  if (!plan.cursor) return null;
  const [record] = await tx
    .select()
    .from(cursors)
    .where(
      and(
        eq(cursors.handleHash, appHash("cursor", plan.cursor)),
        eq(cursors.userId, access.actor.userId),
        eq(cursors.appId, access.scope.appId),
        eq(cursors.releaseId, access.scope.releaseId),
        eq(cursors.collectionId, c.id),
        gt(cursors.expiresAt, sql`clock_timestamp()`),
      ),
    );
  if (!record) throw unavailable();
  return {
    id: record.lastRowId,
    check: (version: number) => {
      if (record.queryHash !== cursorDigest(access, c, plan, { id: record.lastRowId, version }))
        throw unavailable();
    },
  };
}
