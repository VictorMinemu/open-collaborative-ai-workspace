import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-29, D-30, D-31, D-45, D-46; AGS4-06): a bot's fixed connector account under `/api/v1`: who may set
 * it, connect it (a key or OAuth), test it, switch the mode and disconnect it; sealed per bot and used only through the
 * connector proxy.
 *
 * Seam (07.26-07): final signature, called once in the connectors module's `register`; it registers nothing until
 * 07.26-16 fills it (07.26-30 adds the guided setup). No route exists before its decision does.
 */
export function registerBotAccountRoutes(app: App, core: Core, deps: { perms: PermissionService }): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [app, core, deps];
}
