import type { ApiModule, App, Core } from "../../core";
import type { ApprovalService } from "../approval";
import { createPermissionService } from "../organization";
import { registerHrRoutes } from "./routes";

export {
  decideHr,
  hrAccess,
  isRouteOperator,
  listHrManagers,
  managerOnly,
  requireHrManager,
  withHrLens,
} from "./access";

export interface HrModuleDeps {
  /** The approve-and-apply primitive; later 07.19 plans register `hr.change`, `hr.month_confirm` and the marks on it. */
  approvals: ApprovalService;
}

export interface HrModule {
  module: ApiModule;
}

/**
 * HR (Phase 07.19, ADR-0054): people, pay routes, effective-dated terms and the organization's HR agent, decided by
 * `hr.read` / `hr.manage` (D-25) with the HR lens set only in `access.ts` (PD-08). Amounts are integer minor units
 * (D-40); audit rows carry ids, kinds and codes only.
 */
export function createHrModule(core: Core, deps: HrModuleDeps): HrModule {
  const perms = createPermissionService(core);
  void deps;
  return {
    module: {
      name: "hr",
      register(app: App) {
        registerHrRoutes(app, core, perms);
      },
    },
  };
}
