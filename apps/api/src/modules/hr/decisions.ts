import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import { createHrCards } from "./hr-cards";
import { fundingMarkKind, payoutMarkKind } from "./mark-kinds";
import { monthConfirmKind } from "./month-kind";
import { bindHrApprovals } from "./payouts";

/**
 * Phase 07.19 (D-26, D-39; ADR-0054): the HR approval kinds, registered once on the approval service from the module
 * index. 08: `hr.month_confirm`; 14: `hr.payout_mark` and `hr.funding_mark` (decided by the row's operator only) and
 * the provider chat reads the pay-run step cards through; plan 17 adds `hr.change` here.
 */
export function registerHrDecisions(
  core: Core,
  approvals: ApprovalService,
  deps: { perms: PermissionService },
): void {
  bindHrApprovals(core, approvals);
  approvals.register(monthConfirmKind({ core, perms: deps.perms, approvals: () => approvals }));
  approvals.register(payoutMarkKind({ core }));
  approvals.register(fundingMarkKind({ core, approvals: () => approvals }));
  core.chatAgent.registerHrCards(createHrCards());
}
