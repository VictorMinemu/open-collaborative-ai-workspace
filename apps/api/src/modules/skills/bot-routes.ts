import type { App } from "../../core";
import type { SkillsCtx } from "./index";

/**
 * A team bot's skills [07.27-29] (D-17, D-22): the bot's installs and candidates, installed and removed by whoever may
 * configure the bot. Registers nothing until 07.27-29 fills it (07.27-06 wires it once, when the app mounts the skills
 * module).
 */
export function registerBotSkillRoutes(_app: App, _ctx: SkillsCtx): void {}
