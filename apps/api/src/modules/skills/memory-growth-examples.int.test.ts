import { randomUUID } from "node:crypto";
import { GrowthExampleSet } from "@ocw/contracts";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok, seedCanarySkills } from "../../testing-skills";

let s: GrowthWorld;
let canaries: Awaited<ReturnType<typeof seedCanarySkills>>;
beforeAll(async () => {
  s = await startGrowthWorld();
  canaries = await seedCanarySkills(s.su, { org: s.orgA, ana: s.anaId, sales: s.sales });
});
afterAll(async () => {
  await s?.stop();
});
const url = (id: string) => `/api/v1/skills/${id}/examples`;
const example = () => ({
  id: randomUUID(),
  label: "Weekly update",
  prompt: "Write a release note",
  required: ["Next Step"],
  forbidden: ["confidential"],
});
it("protects private examples even from administrators and serializes competing replacements by revision", async () => {
  const path = url(canaries.personal.skillId);
  const all = Array.from({ length: 8 }, example);
  const body = { expectedVersion: 0, examples: all };
  for (const actor of [s.sam, s.mia, s.lia, s.leo]) {
    expect((await actor.request("GET", path)).status).toBe(404);
    expect((await actor.request("PUT", path, body)).status).toBe(404);
  }
  expect(await ok(s.ana.request("GET", path))).toEqual({ revision: 0, examples: [] });
  for (const examples of [
    [...all, example()],
    [{ ...example(), prompt: "-----BEGIN PRIVATE KEY-----" }],
    [{ ...example(), forbidden: ["next step"] }],
    [{ ...example(), required: ["/foo/"] }],
    [{ ...example(), prompt: "x".repeat(2049) }],
  ])
    expect((await s.ana.request("PUT", path, { expectedVersion: 0, examples })).status).toBe(400);
  const result = await Promise.all([s.ana.request("PUT", path, body), s.ana.request("PUT", path, body)]);
  expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
  const read = GrowthExampleSet.parse(await ok(s.ana.request("GET", path)));
  expect(read).toEqual({ revision: 1, examples: all.map((row) => ({ ...row, required: ["next step"] })) });
  expect(await ok(s.ana.request("PUT", path, { examples: [], expectedVersion: 1 }))).toEqual({
    revision: 2,
    examples: [],
  });
  const { rows } = await s.su.query(
    "select metadata from app.audit_events where action='skill.growth_examples_updated' and resource_id=$1",
    [canaries.personal.skillId],
  );
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).not.toMatch(/release note|next step|confidential/iu);
  expect(s.requests()).toHaveLength(0);
});
it("admits only the live skill owner and responsible maintainers on the shared scope", async () => {
  const path = url(canaries.team.skillId);
  const body = { examples: [example()], expectedVersion: 0 };
  for (const actor of [s.mia, s.leo]) {
    expect((await actor.request("GET", path)).status).toBe(404);
    expect((await actor.request("PUT", path, body)).status).toBe(404);
  }
  await ok(s.lia.request("PUT", path, body));
  expect((await ok(s.ana.request("GET", path))).revision).toBe(1);
  await s.su.query("update app.unit_memberships set role='member' where user_id=$1 and unit_id=$2", [
    s.liaId,
    s.sales,
  ]);
  expect((await s.lia.request("GET", path)).status).toBe(404);
  expect((await s.lia.request("PUT", path, { ...body, expectedVersion: 1 })).status).toBe(404);
});
