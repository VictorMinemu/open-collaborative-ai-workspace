import { AiUsageKind } from "@ocw/contracts";
import { expect, it } from "vitest";
import { usageRowKindText } from "./ai-format";

it("keeps review and comparison charges distinct from chat and each other", () => {
  for (const [kind, label] of [
    ["memory_review", "Memory review"],
    ["skill_evaluation", "Skill evaluation"],
    ["title", "Chat titles"],
    ["chat", null],
  ] as const)
    expect(usageRowKindText({ kind: AiUsageKind.parse(kind) })).toBe(label);
});
