import type { ApprovalKind } from "../approval";
import type { SkillsCtx } from "./index";

/** The approval kind of a skill draft's Save (D-12; reconciliation 1 of the outline). */
export const SKILL_SAVE_KIND = "skill.save";

/** A draft card waits as long as the draft itself (`STORE_SKILL_LIMITS.draftDays`, 14 days). */
const TTL_MS = 14 * 24 * 60 * 60 * 1000;

const notImplemented = () => new Error(`${SKILL_SAVE_KIND} is not implemented yet`);

/**
 * `skill.save` [07.27-10, -25] (D-11, D-12, D-14): the Save of a `skill_draft` card, one-use and hash-bound to the
 * exact draft, decided only by the person the draft was made for and applied by the server (the person's personal
 * skill, or a new version of one they maintain, installed for them). Never auto-approved.
 *
 * Until 07.27-10 fills it, the kind refuses everything (T-0727-06-E): its hash input throws, so no request of the kind
 * can be created; `canDecide` answers false for everyone, so a request seeded underneath can never be decided; `apply`
 * throws. It has no card hook yet.
 */
export function skillSaveKind(_ctx: SkillsCtx): ApprovalKind {
  return {
    kind: SKILL_SAVE_KIND,
    mode: "server_apply",
    resourceType: "skill_draft",
    ttlMs: TTL_MS,
    async hashInput() {
      throw notImplemented();
    },
    async canDecide() {
      return false;
    },
    async audience() {
      return [];
    },
    async view() {
      return { type: "fields", title: "Save skill", fields: [] };
    },
    async apply() {
      throw notImplemented();
    },
  };
}
