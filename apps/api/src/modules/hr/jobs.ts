import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import { runBuild } from "./build";
import { runNotify } from "./notify";
import { runTimeChanged } from "./reconcile";
import { tickHr } from "./tick";
import { runTimeNotify } from "./time-notify";

/**
 * Phase 07.19 (D-28, PD-10, PD-11; ADR-0054): the HR job workers. 08: `hr.month_build` (Build now and the tick both
 * queue it; the job is the only builder). 12: `hr.tick`, the one-minute UTC tick (evaluated once across replicas) that
 * turns each due organization into one build (`tick.ts`). 14: `hr.notify`, the platform's posts to a route's operator
 * (`notify.ts`; plan 17 adds its `question` step). Payloads are ids only; the handler re-reads inside the
 * tenant. Workers run only with `OCW_JOBS_WORKER=on`; tests drive `tickHr` and `core.jobs.drain("hr.month_build")`.
 */
export function registerHrJobs(
  core: Core,
  deps: { approvals: ApprovalService; perms: PermissionService },
): void {
  core.jobs.work("hr.month_build", (data) => runBuild({ core, ...deps }, data));
  core.jobs.work("hr.notify", (data) => runNotify({ core, perms: deps.perms }, data));
  // 07.20 (PD-21): the proactive time posts (06: correction_review, time_corrected).
  core.jobs.work("hr.time_notify", (data) => runTimeNotify({ core, ...deps }, data));
  // 07.20-10 (D-40, PD-20, PD-23): every later change to a person's time facts reaches pay (`reconcile.ts`).
  core.jobs.work("hr.time_changed", (data) => runTimeChanged(core, data));
  core.jobs.schedule("hr.tick", "* * * * *");
  core.jobs.work("hr.tick", async () => {
    const out = await tickHr(core);
    if (out.due > 0) core.log.info(out, "hr tick");
  });
}
