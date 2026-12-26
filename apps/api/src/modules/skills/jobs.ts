import type { Jobs } from "../../lib/jobs";
import { handleCatalogSync } from "./catalog-sync";
import { handleSkillImportParse } from "./import/jobs";
import type { SkillsCtx } from "./index";
import { handleSkillObjectSweep } from "./objects";
import { handleSkillReviewExpire } from "./review-jobs";
import { handleSkillOfferFanout, handleSkillRequiredFanout } from "./share-jobs";

/**
 * The 07.27 phase's five queues (outline § 3.1; ids-only payloads, D-36), in the order 07.27-04 adds them to the
 * catalog, then Phase 07.45's catalog sync.
 */
export const SKILL_QUEUES = [
  "skill_import.parse",
  "skill_offer.fanout",
  "skill_required.fanout",
  "skill_object.sweep",
  "skill_review.expire",
  "skills.catalog_sync",
] as const;

/**
 * Thrown by a skill job handler whose plan has not landed yet. Throwing (never returning) keeps the job failed and
 * retryable in pg-boss, so a job queued before its handler is filled (a `skill_object.sweep` enqueued by 07.27-16
 * before 07.27-27) is retried later instead of being consumed without doing its work. The message names the queue only.
 */
export class SkillJobNotImplementedError extends Error {
  constructor(readonly queue: (typeof SKILL_QUEUES)[number]) {
    super(`skill job ${queue} is not implemented yet`);
    this.name = "SkillJobNotImplementedError";
  }
}

/**
 * Phase 07.27-06 (D-36): the skills module's workers, registered once when the app mounts the module, on the app's job
 * runtime (`core.jobs`, lib/jobs.ts; pg-boss stays behind that port). Payloads are ids only:
 * - `skill_import.parse` (07.27-16, -28): one import's archive parsed in the bounded child, run as the import's owner.
 * - `skill_offer.fanout` / `skill_required.fanout` (07.27-12): one notice per recipient of a team share or a rule.
 * - `skill_object.sweep` (07.27-27): Garage objects no row references any more (`app.skill_object_live`).
 * - `skill_review.expire` (07.27-32): pending reviews past their 14 days. No schedule yet: the plans that fill the
 *   sweeps add theirs.
 * - `skills.catalog_sync` (07.45-01): the build's skill catalog materialized into one organization as read-only,
 *   owner-less company rows (`catalog-sync.ts`); idempotent, so a repeated job changes nothing.
 * Workers run only with `OCW_JOBS_WORKER=on`; tests drain.
 */
export function registerSkillJobs(jobs: Jobs, ctx: SkillsCtx): void {
  jobs.work("skill_import.parse", (data) => handleSkillImportParse(ctx, data));
  jobs.work("skill_offer.fanout", (data) => handleSkillOfferFanout(ctx, data));
  jobs.work("skill_required.fanout", (data) => handleSkillRequiredFanout(ctx, data));
  jobs.work("skill_object.sweep", (data) => handleSkillObjectSweep(ctx, data));
  jobs.work("skill_review.expire", (data) => handleSkillReviewExpire(ctx, data));
  jobs.work("skills.catalog_sync", async (data) => {
    await handleCatalogSync(ctx, data);
  });
}
