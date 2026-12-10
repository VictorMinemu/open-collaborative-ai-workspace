import { z } from "zod";

/**
 * Agent colours (Phase 07.23, D-08, UI-SPEC § 3.3): a closed palette of 8 theme tokens, one per agent, that marks an
 * agent in the switcher, the chat header and the right dock (never text, buttons or links). `agents.color` stores a key;
 * without one the colour is derived from the agent id, so an agent has a colour from creation without a write.
 *
 * Leaf module (imports `zod` only): `agent.ts` (`Agent.color`) and `agent-chats.ts` (`PersonalAgent.color`) both import
 * it, and `agent-chats.ts` imports `agent.ts` and `chat.ts`, so the palette cannot live there without an import cycle.
 */
export const AGENT_COLORS = [
  "indigo",
  "violet",
  "fuchsia",
  "rose",
  "amber",
  "emerald",
  "sky",
  "slate",
] as const;

export const AgentColor = z.enum(AGENT_COLORS);
export type AgentColor = z.infer<typeof AgentColor>;

/** What the colour field and the switcher call each colour. */
export const AGENT_COLOR_LABELS: Readonly<Record<AgentColor, string>> = {
  indigo: "Indigo",
  violet: "Violet",
  fuchsia: "Fuchsia",
  rose: "Rose",
  amber: "Amber",
  emerald: "Emerald",
  sky: "Sky",
  slate: "Slate",
};

/**
 * The colour of an agent that has none stored: the `toneFor` string hash of `apps/web/components/ui/avatar.tsx`
 * (`h = (h * 31 + charCode) >>> 0`) modulo 8. Same id, same colour, on every server and client, so the colour never
 * changes when a stored key replaces the derived one.
 */
export function defaultAgentColor(agentId: string): AgentColor {
  let h = 0;
  for (let i = 0; i < agentId.length; i++) h = (h * 31 + agentId.charCodeAt(i)) >>> 0;
  return AGENT_COLORS[h % AGENT_COLORS.length] ?? AGENT_COLORS[0];
}
