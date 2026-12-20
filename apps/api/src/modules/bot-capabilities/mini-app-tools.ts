import {
  BUILTIN_TOOLS,
  capabilityKindOf,
  MINI_APP_TOOL_FLAGS,
  MINI_APP_TOOL_NAMES,
  type MiniAppToolName,
  type TurnOriginKind,
  type TurnToolFlags,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import type { Core } from "../../core";
import { objectStorageConfigured } from "../artifact";
import { agentResource, orgResource, type PermissionService } from "../organization";
import { approvalModesFor } from "../tool-approval";
import { isOrganizationHrAgent } from "./hr-lock";
import { findBot, loadBotFacts } from "./routes";

export function miniAppsAvailable(core: Core) {
  return Boolean(core.env.miniAppViewerOrigin && objectStorageConfigured(core.env, core.secretStore));
}

export type MiniAppTurn = {
  agentId: string;
  humanUserId: string;
  conversationKind: string;
  origin?: TurnOriginKind;
  tainted?: boolean;
  unattended?: boolean;
  research?: boolean;
  unbounded?: boolean;
};

/** Shared between turn delivery and the dedicated API routes. The turn's stored
 * offer is a ceiling. A new permission cannot add tools to a previously sent turn. */
export async function miniAppToolsForTurn(tx: Tx, core: Core, perms: PermissionService, p: MiniAppTurn) {
  const offered: Array<readonly [MiniAppToolName, TurnToolFlags]> = [];
  if (
    !miniAppsAvailable(core) ||
    p.unattended ||
    p.research ||
    p.unbounded ||
    ["automation", "automation_item", "import", "onboarding", "work_session"].includes(p.origin ?? "")
  )
    return offered;
  const kind = capabilityKindOf(p.conversationKind);
  if (!["dm", "channel", "ai_chat", "group", "dm_shared"].includes(kind)) return offered;
  const row = await findBot(tx, p.agentId);
  if (!row || row.status === "disabled" || (await isOrganizationHrAgent(tx, p.agentId))) return offered;
  const actor = { kind: "agent" as const, agentId: p.agentId, onBehalfOfUserId: p.humanUserId };
  const canUse = await perms.decide(tx, actor, "mini_app.use", orgResource());
  if (!canUse.allowed) return offered;
  const resource = agentResource(await loadBotFacts(tx, row), p.humanUserId);
  const modes = await approvalModesFor(tx, { agentId: p.agentId, userId: p.humanUserId }, [
    BUILTIN_TOOLS.appChange,
  ]);
  for (const name of MINI_APP_TOOL_NAMES) {
    const flags = MINI_APP_TOOL_FLAGS[name];
    const approval = modes.get(name);
    if (
      name === BUILTIN_TOOLS.appDraft &&
      !(await perms.decide(tx, actor, "mini_app.draft", orgResource())).allowed
    )
      continue;
    if (flags.sideEffecting && p.tainted && !approval) continue;
    if (!(await perms.decide(tx, actor, "bot.tool.use", { ...resource, tool: name })).allowed) continue;
    offered.push([name, approval ? { ...flags, approval } : flags]);
  }
  return offered;
}
