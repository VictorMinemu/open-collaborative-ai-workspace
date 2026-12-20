import { expect, it } from "vitest";
import { GrowthReviewOutput, GrowthSettingsUpdate, GrowthStyle } from "./index";

const patch = { op: "add", target: "t1", text: "Avoid acronyms.", sources: ["s1"] };
const change = { journal: "One preference recorded.", operations: [patch] };
it("authorizes exactly the consented output fields and opaque source links", () => {
  const parse = (data: unknown, memory = true) =>
    GrowthReviewOutput({ kind: "private", memory, patterns: false, skills: false }).safeParse(data).success;
  expect(parse(change)).toBe(true);
  for (const p of [
    { target: "/notes.md" },
    { target: crypto.randomUUID() },
    { sources: ["s1", "s1"] },
    { path: "MEMORY.md" },
    { text: "é".repeat(1025) },
    { op: "replace" },
  ])
    expect(parse({ ...change, operations: [{ ...patch, ...p }] })).toBe(false);
  for (const invalid of [
    { operations: [] },
    { ...change, style: "x" },
    { ...change, operations: Array(13).fill(patch) },
    { ...change, ownerId: crypto.randomUUID() },
  ])
    expect(parse(invalid)).toBe(false);
  expect(parse(change, false)).toBe(false);
  expect(
    GrowthReviewOutput({ kind: "shared", memory: true, patterns: false, skills: false }).safeParse(change)
      .success,
  ).toBe(false);
  expect(GrowthStyle.safeParse({ howToTalkToYou: "Be brief.", sources: ["s1"] }).success).toBe(true);
  expect(
    GrowthStyle.safeParse({ howToTalkToYou: "Be brief.", sources: ["s1"], other: "private" }).success,
  ).toBe(false);
});
it("requires independent metered consent and a pinned non-subscription model", () => {
  const input = {
    expectedVersion: 0,
    enabled: true,
    memory: true,
    style: false,
    patterns: false,
    skills: false,
    completions: false,
    sharedScopeId: null,
    model: { backend: "org_key", provider: "openai", modelId: "gpt-4o" },
    timeZone: "UTC",
    allowMetered: true,
  };
  expect(GrowthSettingsUpdate.safeParse(input).success).toBe(true);
  for (const p of [
    { allowMetered: false },
    { ownerUserId: crypto.randomUUID() },
    { model: { ...input.model, backend: "chatgpt_plan" } },
    { model: { ...input.model, url: "https://invalid.test" } },
    { completions: true },
  ])
    expect(GrowthSettingsUpdate.safeParse({ ...input, ...p }).success).toBe(false);
});
