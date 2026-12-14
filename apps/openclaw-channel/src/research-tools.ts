import type { OpenClawPluginApi } from "openclaw/plugin-sdk/channel-core";
import {
  AgentChannelResearchFinish,
  AgentChannelResearchNote,
  AgentChannelResearchPlan,
  AgentChannelResearchStart,
} from "./agent-channel-protocol.js";
import type { ConfinedToolDeps } from "./sandbox-tools.js";
import { RESEARCH_BUDGET_REFUSALS, registerSearchCaller } from "./web-tools.js";

export const RESEARCH_REFUSAL_SENTENCES = {
  not_research_turn: "This turn is not part of a research task.",
  research_closed: "This research task has ended.",
  unknown_subquestion: "Choose a question in the research plan.",
  quote_not_found: "The quote was not found in this source.",
  ...RESEARCH_BUDGET_REFUSALS,
  plan_exists: "The research task already has a plan.",
} as const;

export function registerResearchTools(api: OpenClawPluginApi, deps: ConfinedToolDeps): void {
  const controls = { research: "control", refusals: RESEARCH_REFUSAL_SENTENCES } as const;
  registerSearchCaller(api, deps, {
    name: "ocw_research_start",
    label: "Start research",
    description:
      "Start a research task for a question that needs multiple sources. Choose quick, standard or deep. The workspace schedules the next turn.",
    research: "start",
    refusals: RESEARCH_REFUSAL_SENTENCES,
    schema: AgentChannelResearchStart,
    call: (client, input, signal) => client.researchStart(input, signal),
  });
  registerSearchCaller(api, deps, {
    ...controls,
    name: "ocw_research_plan",
    label: "Plan research",
    description:
      "Break the research question into two to five specific sub-questions. Use their one-based order for notes.",
    schema: AgentChannelResearchPlan,
    call: (client, input, signal) => client.researchPlan(input, signal),
  });
  registerSearchCaller(api, deps, {
    ...controls,
    name: "ocw_research_note",
    label: "Record evidence",
    description:
      "Record a finding for a sub-question number. Include the source id and an exact quote of 20 to 600 characters from a page you read.",
    schema: AgentChannelResearchNote,
    call: (client, input, signal) => client.researchNote(input, signal),
  });
  registerSearchCaller(api, deps, {
    ...controls,
    name: "ocw_research_finish",
    label: "Finish research",
    description:
      "Submit a Markdown report with Summary, Findings, Contradictions and Unresolved sections. Cite only source ids like [S1]. The workspace adds sources and posts the report.",
    schema: AgentChannelResearchFinish,
    call: (client, input, signal) => client.researchFinish(input, signal),
  });
}
