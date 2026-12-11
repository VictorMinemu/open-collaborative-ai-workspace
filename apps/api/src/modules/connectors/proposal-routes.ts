import type { App, Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-27, D-28, D-58; AGS4-05): the proposal routes under `/api/v1`: a member's own proposals (create, list,
 * withdraw) and the admins' review (list, pin, test, decide through the approval primitive).
 *
 * Seam (07.26-07): final signature, called once in the connectors module's `register`; it registers nothing until
 * 07.26-15 (member side) and 07.26-29 (admin side) fill it. No route exists before its decision does.
 */
export function registerProposalRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService; approvals: ApprovalService },
): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [app, core, deps];
}
