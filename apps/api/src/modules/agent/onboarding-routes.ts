import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-01, D-02, D-11, D-13, D-44, D-60; AGS4-01): the onboarding interview's person-facing side.
 *
 * - `registerOnboardingRoutes`: under `/api/v1`, the owner's view of their agent's interview (`GET
 *   /agents/:id/onboarding`) and its actions (start from the offer, decline, skip, restart with `/perfil`), owner-only.
 * - `registerOnboardingJobs`: the `onboarding.sweep` job that closes interviews left idle.
 *
 * Seam (07.26-07): final signatures, each called once in the agent module's `register`; they register no route and no
 * job until 07.26-22 fills them.
 */
export function registerOnboardingRoutes(app: App, core: Core, deps: { perms: PermissionService }): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [app, core, deps];
}

export function registerOnboardingJobs(core: Core): void {
  // Empty until its plan fills it (07.26-07 seam).
  void core;
}
