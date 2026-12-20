import {
  type BackgroundTool,
  OCW_WEB_TOOL_NAMES,
  SEARCH_TOOL_NAMES,
  BUILTIN_TOOLS as T,
  type TurnOriginKind,
  TurnToolFlags,
} from "@ocw/contracts";
import { canonicalHash } from "../../lib/canonical-json";

export type OfferContext = {
  origin: TurnOriginKind;
  offer: "start" | "control" | "view";
  ordinary: boolean;
  mission: boolean;
  helpers: boolean;
};

export function backgroundOffer({
  origin,
  offer,
  ordinary,
  mission,
  helpers,
}: OfferContext): BackgroundTool[] {
  if (!ordinary || offer === "view") return [];
  if (offer === "start") return origin === "mention" || origin === "reply_mode" ? [T.missionPropose] : [];
  if (origin !== "task") return [];
  const offered: BackgroundTool[] = [];
  if (mission) offered.push(T.missionProgress);
  if (helpers) offered.push(T.subagentLaunch, T.subagentList, T.subagentSend, T.subagentStop);
  return offered;
}

export function backgroundScope(
  agent: { modelProvider: string; modelId: string },
  readers: { userIds: readonly string[]; unbounded: boolean },
) {
  return canonicalHash({
    provider: agent.modelProvider,
    modelId: agent.modelId,
    userIds: [...new Set(readers.userIds)].sort(),
    unbounded: readers.unbounded,
  });
}

const helperTools = new Set<string>([
  ...OCW_WEB_TOOL_NAMES,
  ...SEARCH_TOOL_NAMES,
  T.memoryRead,
  T.memoryList,
  T.connectorCall,
  T.httpRequest,
]);
type Parent = { tools: readonly string[]; toolFlags: Record<string, unknown> };
type Current = {
  tools: readonly string[];
  toolFlags: Record<string, TurnToolFlags>;
  connectorTools: ReadonlySet<string>;
};
function intersect(a: TurnToolFlags, b: TurnToolFlags): TurnToolFlags {
  const approval = a.approval === "always" || b.approval === "always" ? "always" : (a.approval ?? b.approval);
  return {
    untrustedOutput: a.untrustedOutput || b.untrustedOutput,
    sideEffecting: a.sideEffecting || b.sideEffecting,
    ...(approval ? { approval } : {}),
  };
}
/** A pin can only narrow an offer. Proxied connector names stay behind the
 * platform proxy. Direct plugin and cell tools are never inherited here. */
export function inheritHelperTools(parent: Parent, live: Current, pin?: string) {
  const tools: string[] = [];
  const toolFlags: Record<string, TurnToolFlags> = {};
  for (const name of parent.tools) {
    if (pin && pin !== name && !(name === T.connectorCall && live.connectorTools.has(pin))) continue;
    if (!helperTools.has(name) && !live.connectorTools.has(name)) continue;
    const current = live.toolFlags[name];
    const before = TurnToolFlags.safeParse(parent.toolFlags[name]);
    if (!live.tools.includes(name) || !current || !before.success) continue;
    tools.push(name);
    toolFlags[name] = intersect(before.data, current);
  }
  if (pin && !tools.includes(pin)) return null;
  if (pin && live.connectorTools.has(pin) && !tools.includes(T.connectorCall)) return null;
  tools.push(T.subagentResult);
  toolFlags[T.subagentResult] = { sideEffecting: false, untrustedOutput: false };
  return { tools, toolFlags };
}
