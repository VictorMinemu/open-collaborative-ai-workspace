import type { ApprovalKind } from "../approval";
import type { SkillsCtx } from "./index";

/** The approval kind of a publish or promote review (D-26, D-27). */
export const SKILL_PUBLISH_KIND = "skill.publish";

/** A review waits 14 days (`STORE_SKILL_LIMITS.reviewDays`), then expires (07.27-32). */
const TTL_MS = 14 * 24 * 60 * 60 * 1000;

const notImplemented = () => new Error(`${SKILL_PUBLISH_KIND} is not implemented yet`);

/**
 * `skill.publish` [07.27-17, -32] (D-26, D-27, D-28): a publish (personal → team, company or project) or a promote
 * (candidate → stable) review, hash-bound to the version's manifest, decided by the people who hold `skill.publish` on
 * the target and applied by the server (the scope moved, or the candidate promoted). Never auto-approved.
 *
 * Until 07.27-17 fills it, the kind refuses everything (T-0727-06-E): its hash input throws, so no request of the kind
 * can be created; `canDecide` answers false for everyone, so a request seeded underneath can never be decided; `apply`
 * throws. It has no card hook yet.
 */
export function skillPublishKind(_ctx: SkillsCtx): ApprovalKind {
  return {
    kind: SKILL_PUBLISH_KIND,
    mode: "server_apply",
    resourceType: "skill_review",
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
      return { type: "fields", title: "Publish skill", fields: [] };
    },
    async apply() {
      throw notImplemented();
    },
  };
}
