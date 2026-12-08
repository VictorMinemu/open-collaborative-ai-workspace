import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { InvitationService } from "../identity";
import type { PermissionService } from "../organization";
import type { OnlineSet } from "../realtime";
import { runBuild } from "./build";
import { runNotify } from "./notify";
import { runOnboardingStart } from "./onboarding";
import { runOnboardingNotify } from "./onboarding-notify";
import { runReceiptNotify } from "./receipt-notify";
import { runTimeChanged } from "./reconcile";
import { tickHr } from "./tick";
import { runTimeNotify } from "./time-notify";
import { tickHrTime } from "./time-tick";

/**
 * Phase 07.19 (D-28, PD-10, PD-11; ADR-0054): the HR job workers. 08: `hr.month_build` (Build now and the tick both
 * queue it; the job is the only builder). 12: `hr.tick`, the one-minute UTC tick (evaluated once across replicas) that
 * turns each due organization into one build (`tick.ts`). 14: `hr.notify`, the platform's posts to a route's operator
 * (`notify.ts`; plan 17 adds its `question` step). Payloads are ids only; the handler re-reads inside the
 * tenant. Workers run only with `OCW_JOBS_WORKER=on`; tests drive `tickHr` and `core.jobs.drain("hr.month_build")`.
 */
export function registerHrJobs(
  core: Core,
  deps: {
    approvals: ApprovalService;
    perms: PermissionService;
    online: Pick<OnlineSet, "onlineUserIds">;
    invitations: Pick<
      InvitationService,
      "createInvitation" | "findPending" | "getInvitation" | "revokeInvitation"
    >;
  },
): void {
  const { online, invitations, ...rest } = deps;
  core.jobs.work("hr.month_build", (data) => runBuild({ core, ...rest }, data));
  core.jobs.work("hr.notify", (data) => runNotify({ core, perms: deps.perms }, data));
  // 07.20 (PD-21): the proactive time posts (06: corrections; 09: time off; 12: unclosed days and presence).
  core.jobs.work("hr.time_notify", (data) => runTimeNotify({ core, ...rest, online }, data));
  // 07.20-10 (D-40, PD-20, PD-23): every later change to a person's time facts reaches pay (`reconcile.ts`).
  core.jobs.work("hr.time_changed", (data) => runTimeChanged(core, data));
  // 07.21-03 (D-20, PD-02 … PD-04, PD-09): a confirmed hire's onboarding. `hr.onboarding_start` is the accept route's
  // link by invitation id; `hr.onboarding_notify` runs its steps (03: `invite`; 07 adds the profile steps).
  core.jobs.work("hr.onboarding_start", (data) => runOnboardingStart(core, data));
  core.jobs.work("hr.onboarding_notify", (data, ctx) =>
    runOnboardingNotify({ core, perms: deps.perms, invitations }, data, ctx),
  );
  // 07.21-09 (D-04, D-24, PD-09, PD-10): the receipt posts (`ask`: the recipient's question; `problem`: the operator's
  // question and the managers' notice).
  core.jobs.work("hr.receipt_notify", (data) =>
    runReceiptNotify({ core, perms: deps.perms, approvals: deps.approvals }, data),
  );
  core.jobs.schedule("hr.tick", "* * * * *");
  core.jobs.work("hr.tick", async () => {
    const out = await tickHr(core);
    if (out.due > 0) core.log.info(out, "hr tick");
  });
  // 07.20-12 (D-04, D-05, D-26, PD-21 … PD-23): the quarter-hour time follow-up (`time-tick.ts`): each person's morning
  // check of unclosed days and the 24 h escalation.
  core.jobs.schedule("hr.time_tick", "*/15 * * * *");
  core.jobs.work("hr.time_tick", async () => {
    const out = await tickHrTime(core, { online });
    if (out.asked > 0 || out.tails > 0 || out.failed > 0) core.log.info(out, "hr time tick");
  });
}
