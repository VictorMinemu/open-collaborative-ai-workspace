import type { App } from "../../core";
import type { SkillsCtx } from "./index";

/**
 * Publishing and review [07.27-17, -32] (D-26, D-27): publish, promote, the decision bound to the version's hash, then
 * withdraw and the review details. Registers nothing until 07.27-17 (and -32) fills it (07.27-06 wires it once, when
 * the app mounts the skills module).
 */
export function registerSkillReviewRoutes(_app: App, _ctx: SkillsCtx): void {}
