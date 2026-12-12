import type { App, Core } from "../../core";
import type { SkillsModule } from "../skills";

/**
 * `GET /api/v1/runtime/skills/:bundleId` [07.27-13] (D-23, D-34): a device fetches the skill bundle of a session it
 * runs, with its device JWT only (`deviceJwtOnly`, `authz: "device"`; never the long-lived device token), the bytes
 * streamed from object storage. Serves nothing until 07.27-13 fills it (07.27-06 wires it once, next to the file
 * transfer route).
 */
export function registerSkillBundleRoutes(_app: App, _core: Core, _deps: { skills: SkillsModule }): void {}
