import type { App, Core } from "../../core";
import type { MemoryService } from "../memory";

/**
 * Phase 07.26 (D-06, D-07, D-47, D-54; AGS4-01): `POST /agent-channel/v1/profile/propose` (`ocw_profile_propose`), the
 * one way the onboarding interview (and later a person's own bot) proposes the person's `PROFILE.md`: a platform-owned
 * `profile` card the person saves, edits or dismisses; the profile is written only by that card (D-56), through
 * `memory.profile` (`MemoryService.profile`).
 *
 * Seam (07.26-07): final signature, called once in the cell scope under `/agent-channel/v1`; it registers nothing
 * until 07.26-10 fills the route (07.26-23 adds the card decision path). No route exists before its decision does.
 */
export function registerProfileProposeRoutes(scope: App, core: Core, deps: { memory: MemoryService }): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [scope, core, deps];
}
