import { APP_COMPANY_KIND, AppCollections, AppServices } from "@ocw/contracts";
import { appShareRequests, apps, appUsage, appVersions, orgMembers, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { ApprovalKind, ApprovalRow } from "../approval";
import type { AppActor, Apps } from "./context";
import { accessChanged } from "./live";
import { administrators, companySize, writeShare } from "./share";
import { namedServices } from "./store";

/**
 * `app.company` (ADR-0173): an owner who is not an administrator asks to share an app with everybody. One administrator
 * decides, seeing what it is, whose it is and what it holds, never its rows.
 */

/**
 * Reads the request and its app as the person who asks: an administrator cannot open an app nobody shared with them. Only
 * the fixed reads below run inside.
 */
async function asRequester<T>(tx: Tx, userId: string, read: () => Promise<T>): Promise<T> {
  const { rows } = await tx.execute<{ uid: string | null }>(
    sql`select current_setting('app.user_id', true) as uid`,
  );
  await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
  try {
    return await read();
  } finally {
    await tx.execute(sql`select set_config('app.user_id', ${rows[0]?.uid ?? ""}, true)`);
  }
}

async function asked(tx: Tx, row: ApprovalRow) {
  const userId = row.requestedForUserId;
  if (!userId) return null;
  return asRequester(tx, userId, async () => {
    const [found] = await tx
      .select({
        request: appShareRequests,
        app: apps,
        collections: appVersions.collections,
        services: appVersions.services,
        rows: appUsage.rows,
        owner: orgMembers.displayName,
      })
      .from(appShareRequests)
      .innerJoin(apps, and(eq(apps.id, appShareRequests.appId), isNull(apps.archivedAt)))
      .innerJoin(appVersions, eq(appVersions.id, apps.versionId))
      .innerJoin(orgMembers, eq(orgMembers.userId, apps.ownerId))
      .leftJoin(appUsage, eq(appUsage.appId, apps.id))
      .where(
        and(
          eq(appShareRequests.id, row.resourceId),
          eq(appShareRequests.requestedBy, userId),
          eq(apps.ownerId, userId),
          isNull(appShareRequests.agentId),
        ),
      );
    return found ?? null;
  });
}

export function companyKind(ctx: Apps): ApprovalKind {
  const close = (tx: Tx, row: ApprovalRow) =>
    tx
      .update(appShareRequests)
      .set({ closedAt: sql`now()` })
      .where(and(eq(appShareRequests.id, row.resourceId), isNull(appShareRequests.closedAt)));
  const title = (name: string) => `Share “${name}” with the whole company`;
  return {
    kind: APP_COMPANY_KIND,
    mode: "server_apply",
    resourceType: "app_share_request",
    ttlMs: 14 * 24 * 60 * 60 * 1000,
    async hashInput(tx, row) {
      const it = await asked(tx, row);
      if (!it) throw new Error("app_share_request_gone");
      return [it.request.id, it.app.id, it.request.requestedBy, it.request.role];
    },
    canDecide: async (tx, userId, row) =>
      (await administrators(tx, ctx, [userId])).length === 1 && !!(await asked(tx, row)),
    audience: (tx) => administrators(tx, ctx),
    async headline(tx, row) {
      const it = await asked(tx, row);
      return {
        title: it ? title(it.app.name) : "Share a mini app",
        context: "Mini apps",
        requester: it?.owner ?? "",
        tags: [],
      };
    },
    async view(tx, row) {
      const it = await asked(tx, row);
      if (!it) return { type: "fields", title: "Share a mini app", fields: [] };
      const lists = AppCollections.parse(it.collections);
      const services = await namedServices(tx, { services: AppServices.parse(it.services) });
      const hidden = lists.filter((c) => c.sees !== "everyone").map((c) => c.label);
      return {
        type: "fields",
        title: title(it.app.name),
        fields: [
          { label: "App", value: `${it.app.icon} ${it.app.name}` },
          ...(it.app.description ? [{ label: "What it is for", value: it.app.description }] : []),
          { label: "Owner", value: it.owner },
          { label: "Who gets it", value: `Everyone in the company, ${await companySize(tx)} people now` },
          { label: "They can", value: it.request.role === "view" ? "Look at it" : "Use it and add to it" },
          { label: "Lists", value: lists.map((c) => c.label).join(", ") || "None" },
          ...(hidden.length ? [{ label: "Not seen by everyone", value: hidden.join(", ") }] : []),
          ...(services.length
            ? [
                {
                  label: "Asks each person to use",
                  value: `${services.map((s) => s.name).join(", ")}, with their own account`,
                },
              ]
            : []),
          { label: "Rows now", value: String(it.rows ?? 0) },
        ],
      };
    },
    async apply(tx, row, { deciderUserId }) {
      const it = await asked(tx, row);
      if (!it || it.request.closedAt) return { ok: false, code: "app_gone" };
      const { organizationId, targetKind, targetId, role } = it.request;
      const decider: AppActor = { organizationId, userId: deciderUserId, madeBy: "person" };
      await writeShare(tx, ctx, decider, it.app.id, { targetKind, targetId, role });
      await close(tx, row);
      await accessChanged(tx, ctx, it.app.id);
      return { ok: true };
    },
    async settled(tx, row) {
      await close(tx, row);
    },
    async gone(tx, row) {
      const it = await asked(tx, row);
      return !it || it.request.closedAt ? "withdrawn" : null;
    },
  };
}
