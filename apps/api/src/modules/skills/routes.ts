import type { App } from "../../core";
import type { SkillsCtx } from "./index";

/**
 * The store's person routes [07.27-11, -27] (D-15 … D-17; outline § 3.3): the Skills lists, a skill's detail, versions,
 * files and diff, the built-in page, Install / Uninstall / channel / pin; then rollback, archive, restore, delete, Mark
 * as reviewed, usage, access and export. Registers nothing until 07.27-11 (and -27) fills it (07.27-06 wires it once,
 * when the app mounts the skills module).
 */
export function registerSkillStoreRoutes(_app: App, _ctx: SkillsCtx): void {}
