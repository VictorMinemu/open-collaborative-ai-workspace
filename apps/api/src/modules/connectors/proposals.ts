import type { Core } from "../../core";
import type { ApprovalService } from "../approval";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-27, D-28, D-51, D-58; AGS4-05): members propose a connector the organization does not have yet. A
 * proposal is a pending `connector.add` approval an admin decides with a pinned URL and an optional test run; member
 * URLs are public https only (D-51). The service the agent channel's connector cards (`proposals`) and the proposal
 * routes use.
 *
 * Seam (07.26-07): final signature, called once when the connectors module is created; it registers no approval kind
 * and returns an empty service until 07.26-15 fills it (07.26-29 adds the admin side).
 */
export function registerProposals(
  core: Core,
  deps: { perms: PermissionService; approvals: ApprovalService },
) {
  // Empty until its plan fills it (07.26-07 seam).
  void [core, deps];
  return {};
}

/** The connectors module's proposal service (what `registerProposals` returns). */
export type ConnectorProposals = ReturnType<typeof registerProposals>;
