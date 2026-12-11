import type { App, Core } from "../../core";

/**
 * Phase 07.26 (D-21, D-22, D-23; AGS4-03): `POST /agent-channel/v1/skills/read` (`ocw_skill_read`), a bot reads one of
 * the platform's system skills listed on its turn (`available_skills`), decided like every cell tool, capped per turn,
 * audited with names and ids only.
 *
 * Seam (07.26-07): final signature, called once in the cell scope under `/agent-channel/v1`; it registers nothing
 * until 07.26-12 fills the route. No route exists before its decision does.
 */
export function registerSkillRoutes(scope: App, core: Core): void {
  // Empty until its plan fills it (07.26-07 seam).
  void [scope, core];
}
