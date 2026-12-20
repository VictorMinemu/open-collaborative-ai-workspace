import { randomUUID } from "node:crypto";
import { MINI_APP_TOOL_FLAGS } from "../../packages/contracts/src/bot-capabilities";
import {
  AgentChannelMiniAppChange,
  AgentChannelMiniAppChangeResponse,
  AgentChannelMiniAppDraft,
  AgentChannelMiniAppDraftResponse,
  AgentChannelMiniAppQuery,
  AgentChannelMiniAppQueryResponse,
  type MiniAppToolName,
} from "../../packages/contracts/src/mini-app-tools";
import type { FakeCellPlugin, MentionPayload } from "./fake-cell-plugin";

type WithoutEvent<T> = T extends unknown ? Omit<T, "eventId" | "toolCallId"> : never;

/** The synthetic persona can only submit inputs from the active offer. Successes,
 * receipts, links and references always come from the real Agent Channel service. */
export function miniAppAgent(cell: FakeCellPlugin, mention: MentionPayload) {
  const { eventId, turn } = mention;
  async function invoke(name: MiniAppToolName, path: "draft" | "query" | "change", body: unknown) {
    const flags = turn?.toolFlags?.[name];
    const expected = MINI_APP_TOOL_FLAGS[name];
    if (
      !turn?.tools.includes(name) ||
      !flags ||
      flags.untrustedOutput !== expected.untrustedOutput ||
      flags.sideEffecting !== expected.sideEffecting
    )
      throw new Error("Missing mini app offer");
    const result = await cell.request("POST", "/mini-apps/" + path, body);
    if (result.status !== 200) throw new Error("Mini app response status " + result.status);
    return result.body;
  }
  return {
    async draft(input: WithoutEvent<AgentChannelMiniAppDraft>) {
      const body = AgentChannelMiniAppDraft.parse({ ...input, eventId });
      return AgentChannelMiniAppDraftResponse.parse(await invoke("ocw_app_draft", "draft", body));
    },
    async query(input: WithoutEvent<AgentChannelMiniAppQuery>) {
      const body = AgentChannelMiniAppQuery.parse({ ...input, eventId });
      return AgentChannelMiniAppQueryResponse.parse(await invoke("ocw_app_query", "query", body));
    },
    async change(input: WithoutEvent<AgentChannelMiniAppChange>, toolCallId: string = randomUUID()) {
      const body = AgentChannelMiniAppChange.parse({ ...input, eventId, toolCallId });
      return AgentChannelMiniAppChangeResponse.parse(await invoke("ocw_app_change", "change", body));
    },
  };
}
