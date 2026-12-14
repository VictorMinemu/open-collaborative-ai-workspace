import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import {
  AgentChannelMemorySearch,
  AgentChannelRecall,
  AgentChannelSearch,
} from "./agent-channel-protocol.js";
import type { ConfinedToolDeps } from "./sandbox-tools.js";
import { registerSearchCaller } from "./web-tools.js";

export const SEARCH_REFUSAL_SENTENCES = {
  search_limit: "The workspace search limit for this turn has been reached.",
} as const;

export function registerSearchTools(api: OpenClawPluginApi, deps: ConfinedToolDeps): void {
  registerSearchCaller(api, deps, {
    name: "ocw_search",
    label: "Search the workspace",
    description:
      "Find messages, board cards, files and memory visible to this conversation. Filter by kind or by inclusive dates in YYYY-MM-DD format.",
    refusals: SEARCH_REFUSAL_SENTENCES,
    schema: AgentChannelSearch,
    call: (client, input, signal) => client.search(input, signal),
  });
  registerSearchCaller(api, deps, {
    name: "ocw_recall",
    label: "Recall a conversation",
    description:
      "Find earlier conversations by date or words. Scope defaults to this agent. Use all when asked about other conversations.",
    refusals: SEARCH_REFUSAL_SENTENCES,
    schema: AgentChannelRecall,
    call: (client, input, signal) => client.recall(input, signal),
  });
  registerSearchCaller(api, deps, {
    name: "ocw_memory_search",
    label: "Search memory",
    description: "Find relevant passages in memory. Optionally select personal, agent or listed scope ids.",
    refusals: SEARCH_REFUSAL_SENTENCES,
    schema: AgentChannelMemorySearch,
    call: (client, input, signal) => client.memorySearch(input, signal),
  });
}
