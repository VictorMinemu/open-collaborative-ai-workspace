import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";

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
      "select learning_input, deleted_at, (select count(*)::int from app.message_versions where message_id=$1) as revisions from app.messages where id=$1",
      [id],
    )
  ).rows[0];
const edit = (id: string, body: string, kind?: string) =>
  s.ana.request("PATCH", `/api/v1/messages/${id}`, { body, learningInput: kind ? { kind } : undefined });

it("keeps a directly typed revision eligible and makes exclusion sticky for later replacements", async () => {
  const typed = await s.post("Original");
  await ok(edit(typed, "Corrected", "typed"));
  expect(await origin(typed)).toMatchObject({ learning_input: "typed", revisions: 1 });
  await ok(edit(typed, "Changed without proof"));
  await ok(edit(typed, "Retyped", "typed"));
  expect(await origin(typed)).toMatchObject({ learning_input: "excluded", revisions: 3 });
  for (const fields of [{ learningInput: undefined }, { learningInput: { kind: "excluded" } }]) {
    const id = await s.post("Draft", { fields });
    await ok(edit(id, "A clean edit", "typed"));
    expect(await origin(id)).toMatchObject({ learning_input: "excluded" });
  }
  const command = await s.post("A personal note");
  await ok(edit(command, "/canary-personal next", "typed"));
  expect((await origin(command)).learning_input).toBe("excluded");
});

it("does not accept an edit after withdrawal, by a peer or from a foreign organization", async () => {
  const id = await s.post("Withdraw me");
  const path = `/api/v1/messages/${id}`;
  for (const who of [s.mia, s.leo])
    expect([403, 404]).toContain(
      (await who.request("PATCH", path, { body: "Impersonation", learningInput: { kind: "typed" } })).status,
    );
  await Promise.all([s.ana.request("DELETE", path), edit(id, "Late edit", "typed")]);
  expect((await origin(id)).deleted_at).not.toBeNull();
  expect((await origin(id)).learning_input).toBe("excluded");
  expect((await edit(id, "After deletion", "typed")).status).toBe(409);
});
