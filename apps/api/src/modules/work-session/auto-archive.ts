import { type Tx, tenantOf } from "@ocw/db";
import { sql } from "drizzle-orm";
import type { Core } from "../../core";
import { sessionAdmission } from "./admission";
import { archiveWorkSession, type WorkSessionControllerDeps } from "./controller";
import { pendingConversion } from "./scratch";

const PAGE = 50;
// Keep the PostgreSQL timestamp through the round trip. A Date would discard
// microseconds and could skip a page or archive a different completion.
type Candidate = { id: string; completed: string };

async function candidates(tx: Tx, after: Candidate | undefined) {
  const cursor = after
    ? sql`and (s.completed_at, s.id) > (${after.completed}::timestamptz, ${after.id}::uuid)`
    : sql``;
  return (
    await tx.execute<Candidate>(sql`
    select s.id, s.completed_at::text as completed from app.work_sessions s
    join app.work_zone_policies p on p.organization_id=s.organization_id
    where s.organization_id=${tenantOf(tx).organizationId}
      and p.completed_archive_days is not null
      and s.status='completed' and s.completed_at is not null
      and s.completed_at<=statement_timestamp()-p.completed_archive_days*interval '24 hours'
      ${cursor}
    order by s.completed_at, s.id limit ${PAGE}
  `)
  ).rows;
}

async function archiveDue(tx: Tx, deps: WorkSessionControllerDeps, candidate: Candidate) {
  const s = await deps.svc.lock(tx, candidate.id);
  if (s?.status !== "completed" || !s.completedAt || s.folderPreparationId || s.checkoutConflict) return;

  // A policy or project writer can also be waiting for this session. In that
  // order, defer to the next scan. Otherwise pin both rows until commit.
  const due = await tx.execute(sql`
    select 1 from app.work_sessions s
    join app.work_zone_policies p on p.organization_id=s.organization_id
    join app.projects project on project.organization_id=s.organization_id
      and project.id=s.project_id and project.device_id=s.device_id
    where s.organization_id=${tenantOf(tx).organizationId} and s.id=${s.id}
      and s.completed_at=${candidate.completed}::timestamptz
      and p.completed_archive_days is not null
      and s.completed_at<=statement_timestamp()-p.completed_archive_days*interval '24 hours'
      and project.kind='folder' and project.removed_at is null and project.folder_preparation_id is null
      and not exists (select from app.device_commands c
        where c.organization_id=s.organization_id and c.work_session_id=s.id and c.status in ('pending','sent'))
      and not exists (select from app.work_prompts q
        where q.organization_id=s.organization_id and q.work_session_id=s.id and q.status in ('queued','dispatched','running'))
      and not exists (select from app.work_approvals a
        where a.organization_id=s.organization_id and a.work_session_id=s.id and a.status='pending')
    for share of p,project skip locked
  `);
  if (!due.rows.length || (await pendingConversion(tx, s.id))) return;
  if ((await sessionAdmission(tx, deps.startDeps.perms, s)) !== "allowed") return;
  await archiveWorkSession(tx, deps, s, { automatic: true });
}

export function registerCompletedArchive(core: Core, deps: WorkSessionControllerDeps) {
  core.jobs.schedule("work_session.archive_scan", "17 * * * *");
  core.jobs.work("work_session.archive_scan", async (_data, { signal }) => {
    let cursor: string | null = null;
    for (;;) {
      signal.throwIfAborted();
      const due: { rows: { organization_id: string }[] } = await core.db.pool.query(
        "select organization_id from app.due_work_archive_orgs($1::uuid)",
        [cursor],
      );
      for (const { organization_id: organizationId } of due.rows) {
        cursor = organizationId;
        const tenant = { organizationId, userId: null };
        let after: Candidate | undefined;
        for (;;) {
          const page: Candidate[] = await core.db.withTenant(tenant, (tx) => candidates(tx, after));
          for (const candidate of page) {
            signal.throwIfAborted();
            await core.db.withTenant(tenant, (tx) => archiveDue(tx, deps, candidate));
          }
          if (page.length < PAGE) break;
          after = page.at(-1);
        }
      }
      if (due.rows.length < 100) return;
    }
  });
}
