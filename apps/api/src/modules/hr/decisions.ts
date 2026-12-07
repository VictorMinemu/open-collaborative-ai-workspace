import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import { monthConfirmKind } from "./month-kind";

/**
 * Phase 07.19 (D-26; ADR-0054): the HR approval kinds, registered once on the approval service from the module index.
 * 08: `hr.month_confirm`; plans 14 and 17 add the marks and `hr.change` here.
 */
export function registerHrDecisions(
  core: Core,
  approvals: ApprovalService,
  deps: { perms: PermissionService },
): void {
  approvals.register(monthConfirmKind({ core, perms: deps.perms }));
}
