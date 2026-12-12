import type { App, Core } from "../../core";
import type { SkillsModule } from "../skills";

/**
 * `POST /agent-channel/v1/skills/draft` [07.27-10, -25] (`ocw_skill_draft`; D-11, D-12, D-14): a bot drafts a skill for
 * its turn's human; the API validates and scans it, stages the draft and posts the platform `skill_draft` card that
 * only that person can Save (`skill.save`), Edit or Discard. Registered in the cell scope; serves nothing until
 * 07.27-10 fills it (07.27-06 wires it once at boot).
 */
export function registerSkillDraftRoutes(_scope: App, _core: Core, _deps: { skills: SkillsModule }): void {}
