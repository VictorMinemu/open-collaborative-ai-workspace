import type { JobData } from "../../lib/jobs";
import type { SkillsCtx } from "./index";
import { SkillJobNotImplementedError } from "./jobs";

/**
 * `skill_review.expire` [07.27-32] (D-27, D-36): pending reviews past their 14 days end `expired`
 * (`app.expire_skill_reviews`), each author told through `skill.review_decided`. Ids only. Throws until 07.27-32 fills
 * it.
 */
export async function handleSkillReviewExpire(
  _ctx: SkillsCtx,
  _data: JobData<"skill_review.expire">,
): Promise<void> {
  throw new SkillJobNotImplementedError("skill_review.expire");
}
