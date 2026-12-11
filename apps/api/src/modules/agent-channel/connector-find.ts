import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-25, D-26, D-59; AGS4-04): finding a connector for what the person wants to do.
 *
 * - `registerConnectorFindRoutes`: `POST /agent-channel/v1/connectors/find` (`ocw_connector_find`), the cell tool a bot
 *   calls on its turn; decided like every cell tool, the registry's text is data shown to the model through a fixed
 *   shape, never instructions (D-26). Filled by 07.26-14.
 * - `registerConnectorFindUserRoutes`: the person's own search under `/api/v1` (the offer card's "Other matches",
 *   the setup sheet), as the signed-in member. Filled by 07.26-28.
 *
 * Seam (07.26-07): final signatures, each called once (the cell route in the cell scope, the user route on the module's
 * `/api/v1` app); they register nothing until their plans fill them. No route exists before its decision does.
 */
export function registerConnectorFindRoutes(
  scope: App,
  core: Core,
  deps: { perms: PermissionService },
): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [scope, core, deps];
}

export function registerConnectorFindUserRoutes(
  app: App,
  core: Core,
  deps: { perms: PermissionService },
): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [app, core, deps];
}
