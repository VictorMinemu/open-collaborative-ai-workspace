import type { SkillsCtx } from "./index";
import { skillPublishKind } from "./publish-kind";
import { skillSaveKind } from "./save-kind";

/**
 * Phase 07.27-06 (D-12, D-27): registers the skills module's two approval kinds on the app's approval service, once,
 * when the module is created (before any request can name them): `skill.save` (filled by 07.27-10, -25) and
 * `skill.publish` (07.27-17, -32). Until then both refuse every decision.
 */
export function registerSkillApprovalKinds(ctx: SkillsCtx): void {
  ctx.approvals.register(skillSaveKind(ctx));
  ctx.approvals.register(skillPublishKind(ctx));
}
