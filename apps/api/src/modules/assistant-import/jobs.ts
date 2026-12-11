import { type ImportCtx, parseImport, runImportSweep } from "./service";

/**
 * Phase 07.26 (D-15, D-19): the import module's workers.
 *
 * - `assistant_import.parse`: its payload is ids only (`organizationId`, `userId`, `importId`): the owner-only policy
 *   hides the import from a user-less transaction, so the job runs as its owner. The archive is parsed only in the
 *   bounded child (`parseExport`, called by `parseImport`); this process never inflates or parses it. A throw is
 *   retried by pg-boss and the import, still `parsing`, is decided again.
 * - `assistant_import.sweep` hourly at :23 UTC (07.26-26): raw uploads older than 24 h, previews older than 7 days and
 *   applied file lists older than 30 days (`runImportSweep`, every row in its owner's tenant). No payload.
 *
 * Workers run only with `OCW_JOBS_WORKER=on`; tests drain the queues.
 */
export function registerImportJobs(ctx: ImportCtx): void {
  ctx.core.jobs.work("assistant_import.parse", (data) => parseImport(ctx, data));
  ctx.core.jobs.schedule("assistant_import.sweep", "23 * * * *");
  ctx.core.jobs.work("assistant_import.sweep", async () => {
    await runImportSweep(ctx, new Date());
  });
}
