import type { GrowthSuggestion } from "@ocw/contracts";
import { stageGrowthPattern } from "./modules/memory-growth/pattern-delivery";
import { reviewRecipe } from "./modules/memory-growth/review-request";
import { growthContext } from "./testing-growth-review";
import type { GrowthWorld } from "./testing-memory-growth";
import { ok } from "./testing-skills";

export function briefing(name = "weekly-briefing", body = "Start with the result. End with the next step.") {
  return {
    action: "skill",
    pattern: name,
    draft: { name, title: "Weekly briefing", description: "Prepare a concise briefing for a project.", body },
  } satisfies GrowthSuggestion;
}
export async function observePattern(
  s: GrowthWorld,
  suggestion: Exclude<GrowthSuggestion, { action: "improvement" }>,
  count = 3,
) {
  const { deps, night, asOwner } = growthContext(s);
  const messageIds: string[] = [];
  for (let i = 0; i < count; i++)
    messageIds.push(await s.post(`Please prepare the ${suggestion.pattern} for team ${i}.`));
  const run = await night();
  const review = await asOwner((tx) => reviewRecipe("private").prepare(tx, deps, run, false));
  if (!review?.data.conversationId) throw Error("No private review");
  const { data } = review;
  const sources = data.pack.sources.filter((r) => r.text.includes(suggestion.pattern)).map((r) => r.id);
  const pattern = { action: suggestion.action, pattern: suggestion.pattern, sources };
  const stage = (conversationId = data.conversationId) =>
    asOwner((tx) =>
      stageGrowthPattern(
        tx,
        deps,
        run,
        { ...data, conversationId },
        { patterns: [pattern], suggestion, journal: undefined, operations: undefined },
      ),
    );
  return { stage, messageIds };
}
export async function skillProposal(s: GrowthWorld, name: string) {
  const { stage, messageIds } = await observePattern(s, briefing(name));
  const item = await stage();
  if (item?.action !== "skill") throw Error("Expected a skill draft");
  const { draftId, messageId, suggestionId } = item;
  const view = (who = s.ana) => who.request("GET", `/api/v1/skill-drafts/${draftId}`);
  const { approval } = await ok(s.ana.request("GET", `/api/v1/cards/${messageId}`));
  const decide = (outcome: "approved" | "denied" = "approved", who = s.ana) =>
    who.request("POST", `/api/v1/cards/${messageId}/decision`, { outcome, actionHash: approval.actionHash });
  const edit = (who = s.ana) =>
    who.request("POST", "/api/v1/skills", { ...briefing(name).draft, body: "Edited by the owner.", draftId });
  const state = async () =>
    (await s.su.query("select state from app.memory_growth_suggestions where id=$1", [suggestionId])).rows[0]
      .state;
  return { draftId, messageId, messageIds, suggestionId, view, decide, edit, state };
}

export function scheduleProposal(pattern = "Monday meeting", cron = "0 9 * * 1", timeZone = "UTC") {
  return {
    action: "automation",
    pattern,
    draft: {
      name: pattern,
      instructions: "Prepare the upcoming topics.",
      schedule: { cron, timeZone },
      target: { kind: "dm" },
    },
  } satisfies GrowthSuggestion;
}
export async function proposeSchedule(s: GrowthWorld, pattern: string) {
  const { stage, messageIds } = await observePattern(s, scheduleProposal(pattern));
  const item = await stage();
  if (!item) throw Error("Expected an automation draft");
  const { approvalId, draftId, suggestionId, messageId } = item;
  const detail = (who = s.ana) => who.request("GET", `/api/v1/approvals/${approvalId}`);
  const { actionHash } = await ok(detail());
  const decide = (outcome: "approved" | "denied" = "approved", who = s.ana) =>
    who.request("POST", `/api/v1/approvals/${approvalId}/decision`, { actionHash, outcome });
  const edit = (extra: Record<string, unknown> = {}, who = s.ana) =>
    who.request("POST", "/api/v1/automations", {
      name: "Edited meeting",
      instructions: "Give me a short agenda.",
      agentId: s.nova,
      trigger: { kind: "schedule", schedule: { cron: "0 10 * * 1", timeZone: "Europe/Paris" } },
      target: { kind: "dm" },
      fromApprovalId: approvalId,
      ...extra,
    });
  const state = async () =>
    (await s.su.query("select state from app.memory_growth_suggestions where id=$1", [suggestionId])).rows[0]
      .state;
  return { approvalId, draftId, messageId, suggestionId, detail, decide, edit, state, messageIds };
}
