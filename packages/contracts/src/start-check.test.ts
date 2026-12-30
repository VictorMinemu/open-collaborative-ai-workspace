import { describe, expect, it } from "vitest";
import { START_CHECK_REASONS, StartCheckInput, StartCheckVerdict, startCheckNotice } from "./index";

describe("the answer about a person's words (ADR-0181)", () => {
  it("is clear with nothing missing, or unclear with what is", () => {
    expect(StartCheckVerdict.safeParse({ verdict: "clear", missing: [] }).success).toBe(true);
    expect(StartCheckVerdict.safeParse({ verdict: "unclear", missing: ["device"] }).success).toBe(true);
    for (const bad of [
      { verdict: "clear", missing: ["order"] },
      { verdict: "unclear", missing: [] },
      { verdict: "clear" },
      { verdict: "clear", missing: [], reason: "they said so" },
      { verdict: "yes", missing: [] },
      { verdict: "unclear", missing: ["everything"] },
    ])
      expect(StartCheckVerdict.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("has a sentence for the card whatever is missing, and none when nothing is", () => {
    expect(startCheckNotice([])).toBeNull();
    for (const reason of START_CHECK_REASONS) expect(startCheckNotice([reason])).toMatch(/\.$/u);
    expect(startCheckNotice(["order", "project"])).toBe(
      "Your messages do not make clear the project and the whole order. Check it before you start.",
    );
    expect(startCheckNotice(["project", "unchecked"])).toContain("could not check");
  });

  it("takes no field for tool results or other outside content", () => {
    const input = {
      person: [{ how: "wrote", text: "go" }],
      card: "none",
      untrusted: {
        shown_to_person: [],
        proposed: { project: "a", device: "b", runtime: "c", order: "d" },
        other_projects: [],
      },
    };
    expect(StartCheckInput.safeParse(input).success).toBe(true);
    expect(StartCheckInput.safeParse({ ...input, page: "text" }).success).toBe(false);
    expect(StartCheckInput.safeParse({ ...input, person: [] }).success).toBe(false);
  });
});
