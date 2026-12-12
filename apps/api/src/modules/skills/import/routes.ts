import type { App } from "../../../core";
import type { SkillsCtx } from "../index";

/**
 * Imports [07.27-16, -28] (D-34): a ZIP upload or a Git URL into a scanned preview; then apply, discard and today's
 * count. Registers nothing until 07.27-16 (and -28) fills it (07.27-06 wires it once, when the app mounts the skills
 * module).
 */
export function registerSkillImportRoutes(_app: App, _ctx: SkillsCtx): void {}
