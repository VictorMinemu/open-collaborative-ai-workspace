import { type ImportCtx, parseImport } from "./service";

/**
 * Phase 07.26 (D-15, D-19): the `assistant_import.parse` worker. Its payload is ids only (`organizationId`, `userId`,
 * `importId`): the owner-only policy hides the import from a user-less transaction, so the job runs as its owner. The
 * archive is parsed only in the bounded child (`parseExport`, called by `parseImport`); this process never inflates or
 * parses it. Workers run only with `OCW_JOBS_WORKER=on`; tests drain the queue. A throw is retried by pg-boss and the
 * import, still `parsing`, is decided again.
 */
export function registerImportJobs(ctx: ImportCtx): void {
  ctx.core.jobs.work("assistant_import.parse", (data) => parseImport(ctx, data));
}
