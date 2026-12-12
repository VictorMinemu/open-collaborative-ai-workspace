import type { App } from "../../core";
import type { SkillsCtx } from "./index";

/**
 * Sharing and Required [07.27-12] (D-18, D-19, D-20): grants with their offers, Install / Reject of an offer, mandatory
 * rules and their impact. Registers nothing until 07.27-12 fills it (07.27-06 wires it once, when the app mounts the
 * skills module).
 */
export function registerSkillShareRoutes(_app: App, _ctx: SkillsCtx): void {}
