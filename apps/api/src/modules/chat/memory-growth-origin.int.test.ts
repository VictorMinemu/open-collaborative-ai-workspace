import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it } from "vitest";
import { finishFixtureTurns } from "../../testing";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok, seedCanarySkills } from "../../testing-skills";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
const origin = async (id: string) =>
  (
    await s.su.query(
      "select learning_input as kind,learning_feedback as feedback,learning_invocation_id as ref from app.messages where id=$1",
      [id],
    )
  ).rows[0];
it("stores direct sends privately once and refuses to promote a replay, imported chat, quote or an unknown client", async () => {
  const clientMessageId = randomUUID();
  const send = (fields: Record<string, unknown>) =>
    s.post("Give a short conclusion", { fields: { clientMessageId, ...fields } });
  const first = await send({ learningInput: { kind: "excluded" } });
  expect(await send({})).toBe(first);
  expect(await origin(first)).toMatchObject({ kind: "excluded" });
  const clean = await s.post("Start with conclusions");
  expect(await origin(clean)).toEqual({ kind: "typed", feedback: null, ref: null });
  const dm = await s.post("A personal preference", { conv: s.conv.dm });
  expect(await origin(dm)).toMatchObject({ kind: "typed" });
  await finishFixtureTurns(s.stack, s.su, s.conv.dm);
  const unknown = await s.post("An unclassified draft", { fields: { learningInput: undefined } });
  expect(await origin(unknown)).toMatchObject({ kind: "excluded" });
  const quote = await s.post("> A quotation\nHere is my answer", { fields: { threadRootId: clean } });
  expect(await origin(quote)).toMatchObject({ kind: "excluded" });
  await s.su.query(
    "update app.agent_chats set tainted=true,origin_kind='import',origin_ref=$2 where conversation_id=$1",
    [s.conv.agent, randomUUID()],
  );
  expect(await origin(await s.post("Import notes", { conv: s.conv.agent }))).toMatchObject({
    kind: "excluded",
  });
  expect(
    (
      await s.leo.request("POST", `/api/v1/conversations/${s.conv.ventas}/messages`, {
        body: "No",
        learningInput: { kind: "typed" },
      })
    ).status,
  ).toBe(404);
});

it("requires the exact version receipt and original author for a feedback link", async () => {
  const skill = (await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales })).personal;
  const command = await s.post("/canary-personal outline the next steps", { conv: s.conv.dm });
  expect(await origin(command)).toMatchObject({ kind: "excluded" });
  const { rows } = await s.su.query("select message_id,version_id from app.skill_uses where skill_id=$1", [
    skill.skillId,
  ]);
  expect(rows).toEqual([{ message_id: command, version_id: skill.versionId }]);
  const view = async () =>
    (await ok(s.ana.request("GET", `/api/v1/conversations/${s.conv.dm}/messages`))).messages.find(
      (row: { id: string }) => row.id === command,
    );
  expect(await view()).toMatchObject({
    feedbackForSkill: true,
    invokedSkill: { readable: true, state: "used" },
  });
  await finishFixtureTurns(s.stack, s.su, s.conv.dm);
  const feedback = async (invocationMessageId: string, conv = s.conv.dm) => {
    const id = await s.post("Correct the conclusion", {
      conv,
      fields: { learningInput: { kind: "typed", feedback: { kind: "correction", invocationMessageId } } },
    });
    if (conv === s.conv.dm) await finishFixtureTurns(s.stack, s.su, conv);
    return id;
  };
  const correction = await feedback(command);
  expect(await origin(correction)).toEqual({ kind: "typed", feedback: "correction", ref: command });
  for (const ref of [randomUUID(), correction]) {
    expect(await origin(await feedback(ref))).toEqual({ kind: "excluded", feedback: null, ref: null });
  }
  expect(await origin(await feedback(command, s.conv.ventas))).toMatchObject({ kind: "excluded" });
  await ok(s.ana.request("DELETE", `/api/v1/messages/${command}`));
  expect((await view())?.feedbackForSkill).toBeUndefined();
  expect(await origin(await feedback(command))).toMatchObject({ kind: "excluded" });
});
