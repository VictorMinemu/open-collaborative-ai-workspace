import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";
import type { SkillsModule } from "../skills";

/**
 * `GET /api/v1/work-sessions/:id/skills` [07.27-31] (D-23, D-24): the skills a Work Zone session loaded, as the viewer
 * may see them (a per-viewer surface, never on `ws:`). Serves nothing until 07.27-31 fills it (07.27-06 wires it once).
 */
export function registerSessionSkillRoutes(
  _app: App,
  _core: Core,
  _deps: { perms: PermissionService; skills: SkillsModule },
): void {}
