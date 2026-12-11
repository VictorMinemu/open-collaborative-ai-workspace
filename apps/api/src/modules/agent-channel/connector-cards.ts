import type { App, Core } from "../../core";
import type { ConnectorProposals } from "../connectors";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-25, D-27, D-33, D-34; AGS4-04, AGS4-05): the two platform card kinds of finding and adding a
 * connector in chat.
 *
 * - `registerConnectorCards`: at module creation, the per-viewer card view providers of `connector_offer` and
 *   `connector_setup` (`core.chatAgent.registerCardView`, D-34) and their jobs. Filled by 07.26-14 (offer) and 07.26-28
 *   (setup).
 * - `registerConnectorCardRoutes`: the readers' actions on those cards under `/api/v1` (add, use a key, propose to the
 *   admins through the connectors module's `proposals`), as the signed-in member. Filled by 07.26-14 and 07.26-28.
 *
 * `proposals` is the connectors module's service (null on a hand-built module without one: no proposal is offered).
 *
 * Seam (07.26-07): final signatures, each called once; they register nothing (no view, no job, no route) until their
 * plans fill them.
 */
export function registerConnectorCards(
  core: Core,
  deps: { perms: PermissionService; proposals: ConnectorProposals | null },
): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [core, deps];
}

export function registerConnectorCardRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService; proposals: ConnectorProposals | null },
): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [app, core, deps];
}
