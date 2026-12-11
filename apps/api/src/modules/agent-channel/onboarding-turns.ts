import type { ModelRef } from "@ocw/contracts";
import type { Core } from "../../core";
import type { MemoryService } from "../memory";
import type { PermissionService } from "../organization";

/**
 * Phase 07.26 (D-01, D-02, D-03, D-37, D-43, D-44; AGS4-01): the onboarding interview's turns. The
 * `agent.onboarding_start` worker posts the platform anchor in the person's DM with their new personal agent once the
 * agent is ready and delivers one turn on it (`trigger: "onboarding"`, origin `onboarding` with the interview row as
 * its ref), as that person, unattended; the turn carries the interview blocks and the person's context.
 *
 * Seam (07.26-07): final signature, called once at module creation next to the other turn workers; it registers no job
 * until 07.26-10 fills it.
 */
export interface OnboardingTurnsDeps {
  perms: PermissionService;
  modelLabel?: ((ref: ModelRef) => string) | undefined;
  memory: MemoryService;
}

export function registerOnboardingTurns(core: Core, deps: OnboardingTurnsDeps): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [core, deps];
}
