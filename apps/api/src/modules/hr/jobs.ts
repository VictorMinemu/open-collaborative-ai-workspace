import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import { runBuild } from "./build";

/**
 * Phase 07.19 (D-28, PD-10, PD-11; ADR-0054): the HR job workers. 08: `hr.month_build` (Build now and, from plan 12,
 * the tick both queue it; the job is the only builder). Payloads are ids only; the handler re-reads inside the tenant.
 */
export function registerHrJobs(
  core: Core,
  deps: { approvals: ApprovalService; perms: PermissionService },
): void {
  core.jobs.work("hr.month_build", (data) => runBuild({ core, ...deps }, data));
}
