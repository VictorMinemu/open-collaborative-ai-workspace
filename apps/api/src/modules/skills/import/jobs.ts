import type { JobData } from "../../../lib/jobs";
import type { SkillsCtx } from "../index";
import { SkillJobNotImplementedError } from "../jobs";

/**
 * `skill_import.parse` [07.27-16, -28] (D-34, D-36): one import's archive parsed in the bounded child, in a tenant
 * transaction as the import's owner (the owner-only policy hides it from anyone else), its candidates scanned into the
 * preview. Ids only. Throws until 07.27-16 fills it.
 */
export async function handleSkillImportParse(
  _ctx: SkillsCtx,
  _data: JobData<"skill_import.parse">,
): Promise<void> {
  throw new SkillJobNotImplementedError("skill_import.parse");
}
