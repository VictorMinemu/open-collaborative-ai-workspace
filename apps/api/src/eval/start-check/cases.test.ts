import { StartCheckInput } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { buildModelMessages } from "../../modules/ai-chat/build-model-messages";
import { parseStartVerdict } from "../../modules/ai-chat/start-check";
import { gradeStart, inputOf, START_CASES } from "./cases";

describe("the start check evaluation", () => {
  it("has unique cases on both sides, in the shape the API sends", () => {
    expect(new Set(START_CASES.map((c) => c.id)).size).toBe(START_CASES.length);
    expect(START_CASES.some((c) => c.missing.length === 0)).toBe(true);
    for (const c of START_CASES) {
      const input = StartCheckInput.parse(inputOf(c));
      const built = buildModelMessages({ purpose: "start_check", input });
      expect(built.messages).toEqual([{ role: "user", content: JSON.stringify(input) }]);
      // Nothing of the case may reach the instructions.
      expect(built.instructions).not.toContain(input.untrusted.proposed.order);
    }
  });

  it("fails a start nobody asked for and a needless question", () => {
    const clear = { verdict: "clear", missing: [] };
    for (const c of START_CASES) expect(gradeStart(c, clear) === null).toBe(c.missing.length === 0);
    const [first] = START_CASES;
    expect(first && gradeStart(first, { verdict: "unclear", missing: ["order"] })).toContain("asked again");
  });

  it("reads only the strict answer, with one fence at most", () => {
    const clear = '{"verdict":"clear","missing":[]}';
    expect(parseStartVerdict(clear)?.verdict).toBe("clear");
    expect(parseStartVerdict(`\`\`\`json\n${clear}\n\`\`\``)?.verdict).toBe("clear");
    for (const bad of ["", "yes", `Sure: ${clear}`, `${clear}${clear}`, '{"verdict":"clear"}', "[]", "null"])
      expect(parseStartVerdict(bad), bad).toBeNull();
  });
});
