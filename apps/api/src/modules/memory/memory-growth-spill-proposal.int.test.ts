import { afterAll, beforeAll, expect, it } from "vitest";
import { type GrowthWorld, startGrowthWorld } from "../../testing-memory-growth";
import { readPair, spillProposal } from "./testing-growth-proposals";

let s: GrowthWorld;
beforeAll(async () => {
  s = await startGrowthWorld();
});
afterAll(async () => {
  await s?.stop();
});
it("previews the exact two destinations, rejects changed scans and exposes neither unapproved file", async () => {
  const content = `# Sales\n\n${"c".repeat(8300)}\nnotes for team@example.test\n`;
  const request = await spillProposal(s, "create", content);
  expect(await request.propose({ ...request.input, content: `${content}change` })).toEqual({
    refused: "version_conflict",
  });
  const { view, detail, path, decide } = await request.open();
  expect(view.proposed + view.spill?.content).toBe(content);
  expect(view.spill?.path).toMatch(/^topics\/main-/u);
  expect(view.findings.some((f) => f.kind === "email")).toBe(true);
  expect((await s.leo.request("GET", path)).status).toBe(404);
  expect((await decide("0".repeat(detail.actionHash.length))).status).toBe(409);
  expect(await readPair(s)).toEqual([]);
  await s.denyFolder("topics/");
  const redacted = JSON.stringify((await s.ana.request("GET", path)).body);
  expect(redacted).not.toContain("team@example.test");
  expect(redacted).not.toContain("topics/");
  expect((await decide()).status).not.toBe(200);
  expect(await readPair(s)).toEqual([]);
});
