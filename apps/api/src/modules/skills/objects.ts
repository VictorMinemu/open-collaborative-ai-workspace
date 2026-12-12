import type { JobData } from "../../lib/jobs";
import type { SkillsCtx } from "./index";
import { SkillJobNotImplementedError } from "./jobs";

/**
 * `skill_object.sweep` [07.27-27] (D-09, D-36): removes the skill objects no row references any more
 * (`app.skill_object_live`), for one deleted skill or the daily pass. Ids only. Throws until 07.27-27 fills it, so a
 * sweep queued earlier is retried then instead of being consumed without deleting anything.
 */
export async function handleSkillObjectSweep(
  _ctx: SkillsCtx,
  _data: JobData<"skill_object.sweep">,
): Promise<void> {
  throw new SkillJobNotImplementedError("skill_object.sweep");
}
