import type { Tx } from "@ocw/db";
import type { SkillsCtx } from "./index";

/**
 * The `skill_draft` card's per-viewer view [07.27-10, -25] (D-11, D-12; R11): registered on the chat bridge's card view
 * registry once 07.27-10 adds `skill_draft` to `CARD_VIEW_FIELDS` (`skillDraft`). A no-op until then (07.27-06 calls it
 * once, when the skills module is created).
 */
export function registerSkillDraftCardView(_ctx: SkillsCtx): void {}

/**
 * The view of one `skill_draft` card as `viewerId` sees it (07.27-10 widens the answer to contracts
 * `SkillDraftCardView`): only the person the draft was made for gets its actions. Answers null until then.
 */
export async function skillDraftCardView(
  _tx: Tx,
  _ctx: SkillsCtx,
  _p: { messageId: string; viewerId: string },
): Promise<null> {
  return null;
}
