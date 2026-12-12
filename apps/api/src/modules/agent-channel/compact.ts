import type { App, Core } from "../../core";
import type { PermissionService } from "../organization";

/**
 * `POST /agent-channel/v1/compactions/:compactionId/result` [07.27-18] (D-60): the cell reports how a `/compact` it was
 * asked for ended (`done`, `failed`, `busy`); `done` posts the "Context compacted" system line. Registered in the cell
 * scope; serves nothing until 07.27-18 fills it (07.27-06 wires it once at boot).
 */
export function registerCompactRoutes(_scope: App, _core: Core): void {}

/**
 * `POST /api/v1/conversations/:id/compact` [07.27-18] (D-60): a person who may prompt the conversation's bot asks it to
 * compact its context (`agent.conversation_compact.v1` to the cell, one pending compaction per conversation).
 * Registered on the module's person routes; serves nothing until 07.27-18 fills it (07.27-06 wires it once at boot).
 */
export function registerConversationCompactRoutes(
  _app: App,
  _core: Core,
  _deps: { perms: PermissionService },
): void {}
