import { expect } from "@playwright/test";
import type { ProfileSectionsValue } from "../../packages/contracts/src/memory";
import type { OnboardingState } from "../../packages/contracts/src/onboarding";
import { type Actor, apiAs } from "./actors";
import { freshPersonalBot } from "./bot-tools";
import type { MentionPayload, SimulatedCall } from "./fake-cell-plugin";

/**
 * 07.26-17 (D-01, D-03, D-42): the onboarding interview helpers the 07.26 journey specs (plans 35-39) import read-only.
 * `freshInterviewAgent` creates a member's personal agent and waits for the interview the API starts by itself (D-01);
 * `answerInterview` is the interview persona: an `onboardingAnswer` hook for the fake cell (e2e/support/
 * fake-cell-plugin.ts) that answers each interview turn with the next scripted step, through the same Agent Channel
 * routes the real plugin calls, so the API decides every step. Frozen after 07.26 W2: specs keep their own helpers.
 */

/**
 * One scripted interview turn: a question card (`ocw_ask`), a profile proposal (`ocw_profile_propose`) or any tool calls
 * the fake cell already drives (e.g. `ocw_automation_propose` and `ocw_connector_find` for the first tasks, D-10).
 */
export type InterviewStep =
  | { ask: { question: string; options: string[]; allowOther?: boolean } }
  | { propose: { agentName?: string; sections: ProfileSectionsValue } }
  | { calls: SimulatedCall[] };

/**
 * The member's only personal agent, recreated (`freshPersonalBot` with `{ interview: "running" }`: the default ends
 * the interview, 35-16), once its interview runs: creating the agent starts it (D-01), so this polls the owner's
 * `GET /api/v1/agents/<id>/onboarding` until `status` is `running` (20 s) and expects the interview to live in the
 * agent's DM.
 */
export async function freshInterviewAgent(
  user: Actor,
  userId: string,
): Promise<{ id: string; dmId: string }> {
  const agent = await freshPersonalBot(user, userId, { interview: "running" });
  const api = await apiAs(user);
  try {
    const state = async () => {
      const res = await api.get(`/api/v1/agents/${agent.id}/onboarding`);
      expect(res.ok(), `onboarding of ${agent.id}: ${res.status()}`).toBe(true);
      return (await res.json()) as OnboardingState;
    };
    await expect
      .poll(async () => (await state()).status, {
        timeout: 20_000,
        message: `the interview of ${agent.id} runs`,
      })
      .toBe("running");
    expect((await state()).conversationId, "the interview's chat").toBe(agent.dmId);
  } finally {
    await api.dispose();
  }
  return agent;
}

/** One step as the tool calls the persona makes (optional keys only when the step sets them). */
function callsOf(step: InterviewStep): SimulatedCall[] {
  if ("calls" in step) return step.calls;
  if ("ask" in step) {
    const { question, options, allowOther } = step.ask;
    return [
      {
        tool: "ocw_ask",
        args: { question, options, ...(allowOther === undefined ? {} : { allowOther }) },
      },
    ];
  }
  const { agentName, sections } = step.propose;
  return [
    {
      tool: "ocw_profile_propose",
      args: { ...(agentName === undefined ? {} : { agentName }), sections },
    },
  ];
}

/**
 * An `onboardingAnswer` hook: the n-th interview turn of each agent (one counter per agent id) answers with step n; once
 * the steps run out a turn makes no call (the fake cell then answers with its reply text). Pure apart from its counters.
 */
export function answerInterview(steps: readonly InterviewStep[]): (m: MentionPayload) => SimulatedCall[] {
  const turns = new Map<string, number>();
  return (m) => {
    const n = turns.get(m.agent.id) ?? 0;
    turns.set(m.agent.id, n + 1);
    const step = steps[n];
    return step ? callsOf(step) : [];
  };
}
