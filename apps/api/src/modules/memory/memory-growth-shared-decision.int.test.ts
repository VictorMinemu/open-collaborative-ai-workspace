import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { ok } from "../../testing-skills";
import { readPair } from "./testing-growth-proposals";
import { stagedTeamChange } from "./testing-growth-shared";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("asks the live source again before a preview, a decision or an inbox link", async () => {
  const { decide, messageId, route, id } = await stagedTeamChange(s);
  const before = await ok(s.lia.request("GET", "/api/v1/approvals?role=decider"));
  expect(JSON.stringify(before)).toContain(id);
  const { core } = s.stack.built;
  const guard = core.growthGuard;
  core.growthGuard = undefined;
  try {
    expect((await s.lia.request("GET", route)).status).toBe(404);
    expect([403, 404, 409]).toContain((await decide()).status);
  } finally {
    core.growthGuard = guard;
  }
  await ok(s.ana.request("DELETE", `/api/v1/messages/${messageId}`));
  const requester = await ok(s.ana.request("GET", route));
  expect(requester.view.type).toBe("fields");
  expect(requester.headline).toMatchObject({ context: null, requester: "Member", tags: [] });
  expect(requester.requestedBy).toMatchObject({ userId: s.anaId, displayName: "Ana Sales" });
  expect(JSON.stringify([requester.headline, requester.view])).not.toMatch(/MEMORY\.md|team updates|Sales/u);
  expect((await s.lia.request("GET", route)).status).toBe(404);
  expect(JSON.stringify(await ok(s.lia.request("GET", "/api/v1/approvals?role=decider")))).not.toContain(id);
  expect([403, 404, 409]).toContain((await decide()).status);
  expect(await readPair(s)).toHaveLength(0);
});
