import type { App } from "../../core";
import type { SkillsCtx } from "./index";

/**
 * A person's own skill draft [07.27-25] (D-11, D-12): `GET /skill-drafts/:draftId`, the draft the editor's Edit opens.
 * Registers nothing until 07.27-25 fills it (07.27-06 wires it once, when the app mounts the skills module).
 */
export function registerSkillDraftUserRoutes(_app: App, _ctx: SkillsCtx): void {}
