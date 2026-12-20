import { expect, it } from "vitest";
import { distinctSources, patternKey } from "./patterns";
import { qualifyingSignals } from "./signals";

const note = (
  id: string,
  text = "Use headings",
  signal: "instruction" | "correction" | "edit" | "down" | null = "instruction",
) => ({ messageId: id, workPromptId: null, text, signal, skillId: "skill", skillVersionId: "base" });
it("recognizes direct edits and corrections but requires distinct repeated instructions for that exact version", () => {
  const a = note("a"),
    b = note("b", " USE  headings ");
  expect(qualifyingSignals([a, a])).toEqual([]);
  expect(qualifyingSignals([a, { ...b, skillVersionId: "v2" }])).toEqual([]);
  expect(qualifyingSignals([a, b])).toEqual([a, b]);
  expect(qualifyingSignals([note("a", "text", null)])).toEqual([]);
  for (const kind of ["edit", "correction", "down"] as const) {
    const item = note("a", "use the steps", kind);
    expect(qualifyingSignals([item])).toEqual([item]);
    expect(qualifyingSignals([{ ...item, skillId: null }])).toEqual([]);
  }
});
it("normalizes only pattern spelling, separates action, owner and agent and never counts an edit twice", () => {
  const who = { organizationId: "o", ownerUserId: "u", agentId: "a" };
  const initial = patternKey(who, "skill", " Café status ");
  expect(patternKey(who, "skill", "CAFE\u0301\t status")).toEqual(initial);
  expect(patternKey(who, "automation", "café status")).not.toEqual(initial);
  for (const k of ["organizationId", "ownerUserId", "agentId"])
    expect(patternKey({ ...who, [k]: "other" }, "skill", "café status")).not.toEqual(initial);
  expect(initial).toMatch(/^[\da-f]{64}$/u);
  expect(distinctSources([note("a"), note("a", "Changed"), note("b")])).toHaveLength(2);
});
