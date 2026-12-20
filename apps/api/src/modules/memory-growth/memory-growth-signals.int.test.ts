import { afterAll, beforeAll, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import { growthContext } from "../../testing-growth-review";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok, seedCanarySkills } from "../../testing-skills";
import { loadGrowthEvidence } from "./evidence";
import { collectGrowthSignals } from "./signals";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("proves the sent invocation, delivery, author, immutable version and live personal skill before returning its body", async () => {
  const { asOwner, deps, night, enroll } = growthContext(s);
  const skill = (await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales })).personal;
  await enroll({ memory: false, skills: true });
  const invocation = await s.post("/canary-personal summarize", { conv: s.conv.dm });
  await finishFixtureTurns(s.stack, s.su, s.conv.dm);
  const post = async (kind: "correction" | "instruction", text: string) =>
    s.post(text, {
      conv: s.conv.dm,
      fields: { learningInput: { kind: "typed", feedback: { kind, invocationMessageId: invocation } } },
    });
  const correction = await post("correction", "List the next step last");
  await finishFixtureTurns(s.stack, s.su, s.conv.dm);
  await ok(
    s.ana.request("PATCH", `/api/v1/messages/${correction}`, {
      body: "List it first",
      learningInput: { kind: "typed" },
    }),
  );
  await post("instruction", "Write concisely");
  await finishFixtureTurns(s.stack, s.su, s.conv.dm);
  await s.post("No signal", { conv: s.conv.dm });
  await finishFixtureTurns(s.stack, s.su, s.conv.dm);
  const run = await night();
  const read = () =>
    asOwner(async (tx) => {
      const pack = await loadGrowthEvidence(tx, deps, run, "private");
      if (!pack) return [];
      return collectGrowthSignals(tx, deps, run, pack);
    });
  const list = await read();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({
    skillId: skill.skillId,
    versionId: skill.versionId,
    sources: [expect.any(String)],
  });
  expect(list[0]?.body).toContain("CANARY-PERSONAL");
  await s.su.query("update app.agent_turns set tainted=true where message_id=$1", [invocation]);
  expect(await read()).toEqual([]);
  await s.su.query("update app.agent_turns set tainted=false where message_id=$1", [invocation]);
  await s.su.query(
    "update app.skills set state='archived',archived_at=now(),archived_by=owner_user_id where id=$1",
    [skill.skillId],
  );
  expect(await read()).toEqual([]);
});
