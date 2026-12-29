import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";
import { absenceDecideKind, absenceRequestKind } from "./absence-kind";
import { changeKind } from "./change-kind";
import { timeCorrectKind } from "./correction-kind";
import { createHrCards } from "./hr-cards";
import { fundingMarkKind, payoutMarkKind } from "./mark-kinds";
import { monthConfirmKind } from "./month-kind";
import { bindHrApprovals } from "./payouts";
import { profileConfirmKind } from "./profile-kind";
import { payoutReceiptKind } from "./receipt-kind";

/**
 * Phase 07.19 (D-26, D-39; ADR-0054): the HR approval kinds, registered once on the approval service from the module
 * index. 08: `hr.month_confirm`; 14: `hr.payout_mark` and `hr.funding_mark` (decided by the row's operator only) and
 * the provider chat reads the pay-run step cards through; 17: `hr.change` (every change the HR agent proposes, applied
 * through the panel's services once a manager confirms it).
 */
export function registerHrDecisions(
  core: Core,
  approvals: ApprovalService,
  deps: { perms: PermissionService },
): void {
  bindHrApprovals(core, approvals);
  approvals.register(monthConfirmKind({ core, perms: deps.perms, approvals: () => approvals }));
  approvals.register(payoutMarkKind({ core, perms: deps.perms }));
  approvals.register(fundingMarkKind({ core, perms: deps.perms, approvals: () => approvals }));
  approvals.register(changeKind({ core, perms: deps.perms }));
  // 07.20-06: `hr.time_correct` (a time correction the person, then a manager when pay depends on it, confirms).
  approvals.register(timeCorrectKind({ core, perms: deps.perms }));
  // 07.20-09: `hr.absence_decide` (a manager's decision on a time-off request).
  approvals.register(absenceDecideKind({ core, perms: deps.perms, approvals: () => approvals }));
  // 07.20-09: `hr.absence_request` (the HR agent's time-off request, confirmed by the person).
  approvals.register(absenceRequestKind({ core, perms: deps.perms }));
  // 07.21-05: `hr.profile_confirm` (the HR agent's profile summary, confirmed by the one who asked).
  approvals.register(profileConfirmKind({ core, perms: deps.perms }));
  // 07.21-09: `hr.payout_receipt` (the recipient's "Did you receive …?", decided only by them).
  approvals.register(payoutReceiptKind({ core, perms: deps.perms }));
  core.chatAgent.registerHrCards(createHrCards());
}
