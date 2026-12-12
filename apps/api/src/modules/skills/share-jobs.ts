import type { JobData } from "../../lib/jobs";
import type { SkillsCtx } from "./index";
import { SkillJobNotImplementedError } from "./jobs";

/**
 * `skill_offer.fanout` [07.27-12] (D-18, D-36): one `skill.offered` notice per current member a team share reaches
 * (people shared with directly get theirs in the share's own transaction). Ids only. Throws until 07.27-12 fills it.
 */
export async function handleSkillOfferFanout(
  _ctx: SkillsCtx,
  _data: JobData<"skill_offer.fanout">,
): Promise<void> {
  throw new SkillJobNotImplementedError("skill_offer.fanout");
}

/**
 * `skill_required.fanout` [07.27-12] (D-19, D-36): one digestible `skill.required` notice per member a new mandatory
 * rule covers. Ids only. Throws until 07.27-12 fills it.
 */
export async function handleSkillRequiredFanout(
  _ctx: SkillsCtx,
  _data: JobData<"skill_required.fanout">,
): Promise<void> {
  throw new SkillJobNotImplementedError("skill_required.fanout");
}
