import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";
import type { SkillsModule } from "../skills";

/**
 * `GET /api/v1/conversations/:id/skills` [07.27-30] (D-21, D-31, D-32): the skills the `/` menu offers in a bot
 * conversation or an AI chat, decided for the viewer and for every reader of the conversation (the audience rule).
 * Registered on the module's person routes; serves nothing until 07.27-30 fills it (07.27-06 wires it once at boot).
 */
export function registerConversationSkillRoutes(
  _app: App,
  _core: Core,
  _deps: { perms: PermissionService; skills: SkillsModule },
): void {}
