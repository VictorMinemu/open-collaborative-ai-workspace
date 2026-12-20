import {
  type AiChatPolicy,
  type AiChatSettings,
  type AiToolState,
  type AiToolUnavailableReason,
  aiToolStates,
  type ModelCaps,
  type ModelRef,
} from "@ocw/contracts";
import type { Tx } from "@ocw/db";
import { type ModelGateway, webPolicyReason } from "../model-gateway";
import { orgResource, type PermissionService } from "../organization";
import { aiChatSkillsFor, chatSkillAudience } from "./skills";

/** The server switch, organization policy, requester's permissions and model capabilities all apply to Web. */
export interface WebRuleInput {
  webOff: boolean;
  userId: string;
  policy: AiChatPolicy;
  perms: PermissionService;
  /** Capabilities of the model the answer runs on (null = no model yet: policy and permission only). */
  caps: ModelCaps | null;
  backend: ModelRef["backend"] | null;
}

/** Why Web cannot be used right now, or null when it can (policy → permission → model support). */
export async function webUnavailableReason(tx: Tx, i: WebRuleInput): Promise<AiToolUnavailableReason | null> {
  if (i.webOff) return "web_research_off";
  const policyReason = await webPolicyReason(tx, i.perms, i.userId, i.policy);
  if (policyReason) return policyReason;
  if (i.caps?.webSearch === "none") {
    return i.backend === "chatgpt_plan" ? "not_supported_by_model" : "search_not_configured";
  }
  return null;
}

/** The turn-time rule: true when a web search tool may be attached for this requester and model. */
export async function webAllowed(tx: Tx, i: WebRuleInput): Promise<boolean> {
  if (!i.caps) return false;
  return (await webUnavailableReason(tx, i)) === null;
}

/** Why Skills cannot be used right now, or null when it can: the resolver's `skill.use` (module deny included). */
export async function skillsUnavailableReason(
  tx: Tx,
  i: { userId: string; perms: PermissionService },
): Promise<AiToolUnavailableReason | null> {
  const decision = await i.perms.decide(tx, { kind: "user", userId: i.userId }, "skill.use", orgResource());
  return decision.allowed ? null : "denied";
}

/** The tool states of a chat for the viewer, for the chat's last model. */
export async function toolStates(
  tx: Tx,
  i: {
    userId: string;
    policy: AiChatPolicy;
    perms: PermissionService;
    webOff: boolean;
    gateway: ModelGateway;
    chat: AiChatSettings;
    model: ModelRef | null;
    conversationId: string;
  },
): Promise<AiToolState[]> {
  const caps = i.model ? await i.gateway.capsOf(tx, i.model, i.userId) : null;
  const reason = await webUnavailableReason(tx, { ...i, caps, backend: i.model?.backend ?? null });
  const skillsReason = await skillsUnavailableReason(tx, i);
  const audience = await chatSkillAudience(tx, i.conversationId);
  const count =
    skillsReason === null
      ? await aiChatSkillsFor(tx, {
          requesterUserId: i.userId,
          conversationId: i.conversationId,
          ...audience,
        }).then(({ rows, more }) => rows.length + more)
      : 0;
  return aiToolStates(
    { reason, on: i.chat.tools.web },
    { reason: skillsReason, on: i.chat.tools.skills === true, count, shared: audience.shared },
  );
}
