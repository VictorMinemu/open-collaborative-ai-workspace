import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import { AgentChannelReact, ReactionEmoji } from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import type { ToolGuard } from "./tool-guard.js";
import { REACT_TOOL } from "./turn-scoped-tools.js";

type Context = Pick<OpenClawPluginToolContext, "sessionKey" | "nativeChannelId" | "agentId">;
type Deps = { guard: ToolGuard; client: () => Pick<AgentChannelClient, "react"> | null };
const result = (ok: boolean, text: string, code?: string) => ({
  content: [{ type: "text" as const, text }],
  details: { ok, ...(code ? { code } : {}) },
});

export function createReactTool(deps: Deps, ctx: Context): OpenClawAgentTool {
  return {
    name: REACT_TOOL,
    label: "React to a message",
    description:
      "Acknowledge the person's current message with one emoji. This adds a reaction without sending a message.",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["emoji"],
      properties: { emoji: { type: "string", enum: ReactionEmoji.options } },
    },
    async execute(_callId, params, signal) {
      const t = deps.guard.findTurn(ctx);
      if (!t?.turn.tools.includes(REACT_TOOL))
        return result(false, "Reactions are unavailable on this turn.", "not_in_turn");
      const parsed = AgentChannelReact.pick({ emoji: true }).safeParse(params);
      if (!parsed.success) return result(false, "Choose one of the available reactions.", "bad_params");
      const client = deps.client();
      if (client)
        try {
          const response = await client.react(
            { eventId: t.eventId, agentId: t.agentId, emoji: parsed.data.emoji },
            signal,
          );
          return response.ok
            ? result(true, "Reaction added.")
            : result(false, "This message cannot receive a reaction now.", response.code);
        } catch {
          // Neither credentials nor an upstream error body may reach the model.
        }
      return result(false, "The workspace could not confirm the reaction.", "unreachable");
    },
  };
}

export function registerReactTool(api: OpenClawPluginApi, deps: Deps) {
  api.registerTool((ctx: Context) => createReactTool(deps, ctx), { name: REACT_TOOL });
}
