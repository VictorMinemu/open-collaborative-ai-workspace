import type {
  OpenClawAgentTool,
  OpenClawPluginApi,
  OpenClawPluginToolContext,
} from "openclaw/plugin-sdk/channel-core";
import type { DelegateResult } from "./agent-channel-protocol.js";
import type { AgentChannelClient } from "./api-client.js";
import { requestDelegation } from "./delegation-caller.js";
import type { ToolGuard } from "./tool-guard.js";
import { DELEGATE_TOOL_NAME } from "./turn-scoped-tools.js";

type Context = Pick<OpenClawPluginToolContext, "agentId" | "sessionKey" | "nativeChannelId">;
type Deps = { guard: ToolGuard; client: () => Pick<AgentChannelClient, "delegateBot"> | null };
const unavailable = "This request is unavailable. Ask your owner to review bot settings.";
const uncertain = "Check the pending request with your owner before asking for another change.";

const name = { type: "string", minLength: 1, maxLength: 80 };
const description = { type: ["string", "null"], minLength: 1, maxLength: 500 };
const uuid = { type: "string", format: "uuid" };
const parameters = {
  type: "object",
  additionalProperties: false,
  required: ["operation"],
  properties: {
    operation: { type: "string", enum: ["create", "configure"] },
    unitId: {
      ...uuid,
      type: ["string", "null"],
      description: "For creation, the permitted unit. Use null only for an organization-wide pairing.",
    },
    name,
    description,
    targetId: { ...uuid, description: "The team bot to edit." },
    changes: {
      type: "object",
      additionalProperties: false,
      minProperties: 1,
      properties: { name, description },
    },
  },
};
const answer = (text: string, details: DelegateResult) => ({
  content: [{ type: "text" as const, text }],
  details,
});
const refused = () => answer(unavailable, { status: "refused", reason: "not_allowed" });

/** Event and bot identity come from the active gate. A completed call never implies
 * that anyone approved the change or that the target already exists. */
export function createDelegationTool(deps: Deps, ctx: Context): OpenClawAgentTool {
  return {
    name: DELEGATE_TOOL_NAME,
    label: "Propose a team bot change",
    description:
      "Ask your owner to review one team bot creation or a change to its name and description. Use the exact permitted scope. Each change requires human approval.",
    parameters,
    async execute(_id, params, signal) {
      const turn = deps.guard.findTurn(ctx);
      const client = deps.client();
      if (!turn || !client || !ctx.agentId || !ctx.sessionKey) return refused();
      const result = await requestDelegation(client, turn, params, signal);
      if (signal?.aborted || deps.guard.findTurn(ctx) !== turn) return refused();
      return result.status === "proposed"
        ? answer("The change is ready for human review. Nothing has been applied.", result)
        : answer(result.reason === "unavailable" ? uncertain : unavailable, result);
    },
  };
}
export function registerDelegationTool(api: OpenClawPluginApi, deps: Deps) {
  api.registerTool((ctx: Context) => createDelegationTool(deps, ctx), {
    name: DELEGATE_TOOL_NAME,
    optional: true,
  });
}
