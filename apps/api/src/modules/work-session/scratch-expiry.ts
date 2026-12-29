import { composeNoticeTitle } from "@ocw/contracts";
import { devices, projects, workSessions } from "@ocw/db";
import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import type { Core } from "../../core";
import { createNoticeWriter } from "../../lib/notices";
import { expireAdmissions } from "./admission";
import { archiveWorkSession, type WorkSessionControllerDeps } from "./controller";
import { enqueueScratchDelete, pendingConversion } from "./scratch";

/** The global tick discovers only tenant ids. Names and expiry state never go on the queue. */
export function registerScratchExpiry(core: Core, deps: WorkSessionControllerDeps) {
  const notices = core.notices ?? createNoticeWriter(core);
  core.jobs.schedule("work_session.scratch_scan", "7 * * * *");
  core.jobs.work("work_session.scratch_scan", async () => {
    let cursor: string | null = null;
    for (;;) {
      const due: { rows: { organization_id: string }[] } = await core.db.pool.query<{
        organization_id: string;
      }>("select organization_id from app.due_scratch_orgs($1::uuid)", [cursor]);
      for (const { organization_id: organizationId } of due.rows) {
        cursor = organizationId;
        let after: string | undefined;
        for (;;) {
          const last: string | undefined = await core.db.withTenant(
            { organizationId, userId: null },
            async (tx) => {
              const items = await tx
                .select({
                  projectId: projects.id,
                  deviceId: devices.id,
                  sessionId: workSessions.id,
                  userId: workSessions.createdBy,
                  title: workSessions.title,
                  name: devices.name,
                  notified: projects.scratchNotifiedAt,
                  removed: projects.removedAt,
                  expired: sql<boolean>`${projects.expiresAt}<=now()`,
                  soon: sql<boolean>`${projects.expiresAt}<=now()+interval '1 day'`,
                  available: sql<boolean>`${devices.status}='online' and ${devices.supportsScratch} and ${devices.revokedAt} is null`,
                })
                .from(projects)
                .innerJoin(workSessions, eq(workSessions.projectId, projects.id))
                .innerJoin(devices, eq(devices.id, projects.deviceId))
                .where(
                  and(
                    eq(projects.kind, "scratch"),
                    isNull(projects.scratchRemovedAt),
                    lte(projects.expiresAt, sql`now()+interval '2 days'`),
                    after ? gt(projects.id, after) : undefined,
                  ),
                )
                .orderBy(asc(projects.id))
                .limit(100);
              for (const item of items) {
                const { projectId, sessionId, userId, deviceId } = item;
                if (item.removed) {
                  // A device can reject a deletion (e.g. a folder replaced by a link). Never discard the retry.
                  if (item.available)
                    await enqueueScratchDelete(tx, deps.startDeps.hub, deviceId, sessionId, projectId);
                } else if (item.expired) {
                  await core.jobs.sendInTx(
                    tx,
                    "work_session.scratch_expire",
                    { organizationId, projectId, sessionId },
                    { singletonKey: sessionId },
                  );
                } else if (!item.notified) {
                  const [won] = await tx
                    .update(projects)
                    .set({ scratchNotifiedAt: sql`now()` })
                    .where(
                      and(
                        eq(projects.id, projectId),
                        eq(projects.kind, "scratch"),
                        isNull(projects.scratchNotifiedAt),
                      ),
                    )
                    .returning({ id: projects.id });
                  if (!won) continue;
                  await notices.write(tx, {
                    kind: "work_session.scratch_expiring",
                    userId,
                    title: item.soon
                      ? "Your temporary folder expires soon"
                      : composeNoticeTitle("work_session.scratch_expiring", {}),
                    body: `«${item.title}» on ${item.name}. Convert it to a project to keep it.`,
                    link: { kind: "work_session", sessionId },
                    dedupeKey: "scratch:" + sessionId,
                  });
                }
              }
              return items.length === 100 ? items.at(-1)?.projectId : undefined;
            },
          );
          if (!last) break;
          after = last;
        }
      }
      if (due.rows.length < 100) break;
    }
    await expireAdmissions(core, deps.svc);
  });
  core.jobs.work("work_session.scratch_expire", async ({ organizationId, projectId, sessionId }) => {
    await core.db.withTenant({ organizationId, userId: null }, async (tx) => {
      const s = await deps.svc.lock(tx, sessionId);
      if (!s || s.projectId !== projectId || (await pendingConversion(tx, s.id))) return;
      // Claim once. A stale job after conversion, a mismatched tenant/session, or an early tick is a no-op.
      const [folder] = await tx
        .update(projects)
        .set({ removedAt: sql`now()` })
        .where(
          and(
            eq(projects.id, projectId),
            eq(projects.deviceId, s.deviceId),
            eq(projects.kind, "scratch"),
            eq(projects.createdBy, s.createdBy),
            lte(projects.expiresAt, sql`now()`),
            isNull(projects.removedAt),
          ),
        )
        .returning({ id: projects.id });
      if (!folder) return;
      await archiveWorkSession(tx, deps, s);
      const [host] = await tx.select().from(devices).where(eq(devices.id, s.deviceId));
      // Durable when offline. The hub only releases this command on a service hello advertising scratch.
      if (host?.supportsScratch && !host.revokedAt)
        await enqueueScratchDelete(tx, deps.startDeps.hub, s.deviceId, sessionId, projectId);
      await core.audit.record(tx, {
        action: "work_session.scratch_expired",
        actorKind: "system",
        actorId: null,
        userId: s.createdBy,
        resourceType: "work_session",
        resourceId: sessionId,
        deviceId: s.deviceId,
        sessionId,
        metadata: { projectId },
      });
    });
  });
}
