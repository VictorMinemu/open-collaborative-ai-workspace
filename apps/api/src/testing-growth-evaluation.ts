import { randomUUID } from "node:crypto";
import { dispatchGrowth } from "./modules/memory-growth/dispatch";
import { recordGrowthCandidate } from "./modules/memory-growth/evaluate";
import { checkedReview } from "./modules/memory-growth/review-apply";
import { reviewRecipe } from "./modules/memory-growth/review-request";
import { finishFixtureTurns } from "./testing";
import { growthContext } from "./testing-growth-review";
import type { GrowthWorld } from "./testing-memory-growth";
import { ok, seedSkill } from "./testing-skills";

export const skillExample = (prompt = "Draft a short update") => ({
  id: randomUUID(),
  label: "Outcome first",
  prompt,
  required: ["done", "next step"],
  forbidden: ["private check"],
});
export async function growthSkill(s: GrowthWorld, name: string, prompt?: string | null, team = false) {
  const prefix = `---\nname: ${name}\ndescription: Prepare a project overview.\nlicense: MIT\n---\n`;
  const extra = "Original human template.\n";
  const skill = await seedSkill(s.su, {
    org: s.orgA,
    ownerUserId: s.anaId,
    scope: team ? "unit" : "personal",
    ...(team ? { unitId: s.sales } : {}),
    name,
    description: "Prepare a project overview.",
    files: [
      { path: "SKILL.md", text: `${prefix}Start with pending.\n` },
      { path: "references/example.md", text: extra },
    ],
    install: team
      ? { subject: "unit", subjectId: s.sales, mandatory: true }
      : { subject: "user", subjectId: s.anaId, mandatory: false },
  });
  const update = (expectedVersion: number, example = skillExample()) =>
    ok(
      s.ana.request("PUT", `/api/v1/skills/${skill.skillId}/examples`, {
        expectedVersion,
        examples: [example],
      }),
    );
  const example = skillExample(prompt ?? undefined);
  if (prompt !== null) await update(0, example);
  const conv = team ? s.conv.ventas : s.conv.dm;
  // A correction needs a delivered invocation. Finish the preceding DM before invoking the skill.
  if (!team) await finishFixtureTurns(s.stack, s.su, conv);
  const invocation = await s.post(`${team ? "@scout " : ""}/${name} summarize`, { conv });
  if (!team) await finishFixtureTurns(s.stack, s.su, conv);
  const correction = await s.post("Please give the next step at the end.", {
    conv,
    fields: {
      learningInput: { kind: "typed", feedback: { kind: "correction", invocationMessageId: invocation } },
    },
  });
  if (team) await s.su.query("update app.agent_turns set done_at=now() where conversation_id=$1", [conv]);
  else await finishFixtureTurns(s.stack, s.su, conv);
  return { skill, example, invocation, correction, update, prefix, extra };
}
export async function evaluationFixture(s: GrowthWorld, prompt?: string | null, sequence = 0) {
  const { asOwner, enroll, night, deps } = growthContext(s);
  await enroll({ skills: true, memory: false, expectedVersion: sequence });
  const now = () => new Date(Date.now() + sequence * 86_400_000);
  const fixture = await growthSkill(s, `release-agenda-${sequence}`, prompt);
  const run = await night();
  const reply = await dispatchGrowth(deps, run, reviewRecipe("private"), { now });
  if (!reply.ok) throw Error(reply.reason);
  const item = await asOwner(async (tx) => {
    const checked = await checkedReview(tx, deps, run, "private", reply);
    if (!checked.ok || "howToTalkToYou" in checked.answer) return null;
    return recordGrowthCandidate(tx, deps, checked.run, checked.data, checked.answer);
  });
  if (!item) throw Error("Missing verified candidate");
  return { run, deps, asOwner, item, now, enroll, ...fixture };
}
