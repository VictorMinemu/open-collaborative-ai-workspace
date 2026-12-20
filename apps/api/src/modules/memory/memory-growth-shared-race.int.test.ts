import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { readPair } from "./testing-growth-proposals";
import { stagedTeamChange } from "./testing-growth-shared";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("applies a pending file once even when two promoters decide at the same time", async () => {
  const { id, decide, route } = await stagedTeamChange(s);
  expect((await s.sam.request("GET", route)).status).toBe(200);
  const a = await Promise.all([decide(s.lia), decide(s.sam)]);
  expect(a.filter((r) => r.status === 200)).toHaveLength(1);
  expect([404, 409]).toContain(a.find((r) => r.status !== 200)?.status);
  expect([404, 409]).toContain((await decide()).status);
  expect(await readPair(s)).toEqual([
    expect.objectContaining({
      path: "MEMORY.md",
      version: 1,
      approval_request_id: id,
      content: "- Start team updates with a short summary.\n",
    }),
  ]);
  expect(
    (
      await s.su.query(
        "select count(*)::int n from app.memory_files where scope_id=$1 and path='weekly-log.md'",
        [s.ids.teamScope],
      )
    ).rows[0].n,
  ).toBe(0);
});
