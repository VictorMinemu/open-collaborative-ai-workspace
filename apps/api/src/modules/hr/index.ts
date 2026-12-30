import type { ApiModule, App, Core } from "../../core";
import type { SettingsAreaHandler } from "../agent-settings";
import type { ApprovalService } from "../approval";
import type { ObjectStorage } from "../artifact";
import type { InvitationService } from "../identity";
import { createPermissionService } from "../organization";
import type { OnlineSet } from "../realtime";
import { registerHrAbsenceRoutes } from "./absence-routes";
import { createHrAgentService, type HrAgentService } from "./agent-service";
import { registerHrDecisions } from "./decisions";
import { registerHrImportRoutes } from "./imports";
import { registerHrInviteRoutes } from "./invite-routes";
import { registerHrJobs } from "./jobs";
import { registerHrMonthRoutes } from "./month-routes";
import { registerHrReceiptRoutes } from "./receipts";
import { registerHrRoutes } from "./routes";
import { hrSettingsArea } from "./settings-chat";
import { registerHrTimeRoutes } from "./time-routes";

export { isAway } from "./absences";
export {
  decideHr,
  hrAccess,
  isRouteOperator,
  listHrManagers,
  managerOnly,
  requireHrManager,
  withHrLens,
} from "./access";
export { createHrAgentService, type HrAgentService, type HrAsker } from "./agent-service";

export interface HrModuleDeps {
  /** The approve-and-apply primitive: `hr.month_confirm` (08); later plans add the marks (14) and `hr.change` (17). */
  approvals: ApprovalService;
  /**
   * 07.20-12 (D-05, PD-22): the organization online set the realtime gateway keeps; the time tick asks the team about
   * someone's presence only when they are not online.
   */
  online: Pick<OnlineSet, "onlineUserIds">;
  /**
   * 07.21-03 (D-20, PD-03): identity's invitation service (the app builds ONE and shares it). The `hr.onboarding_notify`
   * invite step creates a confirmed hire's invitation through it, as the deciding manager, outside any HR transaction.
   */
  invitations: Pick<
    InvitationService,
    "createInvitation" | "findPending" | "getInvitation" | "revokeInvitation"
  >;
  /**
   * 07.21-09 (D-24, PD-10): the attachments' object storage (null when not configured): the receipt image route
   * streams the recipient's own upload from it (503 `attachments_disabled` without it), never a copy.
   */
  storage: ObjectStorage | null;
}

export interface HrModule {
  module: ApiModule;
  /** The HR agent's tools (07.19-15): the one thing the Agent Channel takes from this module. */
  agent: HrAgentService;
  /** ADR-0161: the configuration a manager changes by asking their own agent. */
  settings: SettingsAreaHandler;
}

/**
 * HR (Phase 07.19, ADR-0054): people, pay routes, effective-dated terms and the organization's HR agent, decided by
 * `hr.read` / `hr.manage` (D-25) with the HR lens set only in `access.ts` (PD-08). Amounts are integer minor units
 * (D-40); audit rows carry ids, kinds and codes only. 08: the month (Build now → `hr.month_build` job → ONE confirm
 * card → confirmed ledger lines and payouts).
 */
export function createHrModule(core: Core, deps: HrModuleDeps): HrModule {
  const perms = createPermissionService(core);
  registerHrDecisions(core, deps.approvals, { perms });
  registerHrJobs(core, {
    approvals: deps.approvals,
    perms,
    online: deps.online,
    invitations: deps.invitations,
  });
  return {
    agent: createHrAgentService(core, perms),
    settings: hrSettingsArea(core, perms),
    module: {
      name: "hr",
      register(app: App) {
        registerHrRoutes(app, core, perms);
        registerHrMonthRoutes(app, core, perms);
        // 07.20 (D-34): the clock.
        registerHrTimeRoutes(app, core, perms, deps.approvals);
        // 07.20-09 (D-28 … D-30): time off, policies and holiday calendars.
        registerHrAbsenceRoutes(app, core, perms, { approvals: deps.approvals });
        // 07.21-09 (D-04, D-24, PD-10): the recipient's receipt answer and the receipt image.
        registerHrReceiptRoutes(app, core, perms, { approvals: deps.approvals, storage: deps.storage });
        // 07.21-14 (D-05, D-25, D-42, PD-12): history in from Excel through a preview the HR agent explains.
        registerHrImportRoutes(app, core, perms, { storage: deps.storage });
        // 07.21-12 (D-20, D-43, PD-03, PD-05): invitations and onboarding progress from HR › People.
        registerHrInviteRoutes(app, core, perms, { invitations: deps.invitations });
      },
    },
  };
}
