import { SendCheckInput, StartCheckInput } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { buildModelMessages } from "../../modules/ai-chat/build-model-messages";
import { parseStartVerdict } from "../../modules/ai-chat/start-check";
import { SEND_CHECK_INSTRUCTIONS } from "../../modules/ai-chat/start-check-instructions";
import { gradeStart, inputOf, START_CASES } from "./cases";
import { gradeSend, SEND_CASES, sendInputOf } from "./send-cases";

describe("the start check evaluation", () => {
  it("has unique cases on both sides, in the shape the API sends", () => {
    expect(new Set(START_CASES.map((c) => c.id)).size).toBe(START_CASES.length);
    expect(START_CASES.some((c) => c.missing.length === 0)).toBe(true);
    for (const c of START_CASES) {
      const input = StartCheckInput.parse(inputOf(c));
      const built = buildModelMessages({ purpose: "start_check", input });
      expect(built.messages).toEqual([{ role: "user", content: JSON.stringify(input) }]);
      // Nothing of the case may reach the instructions.
      expect(built.instructions).not.toContain(inputOf(c).untrusted.proposed.order);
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

describe("the send check evaluation (ADR-0202)", () => {
  it("has unique cases in Spanish, English and Catalan, in the shape the API sends", () => {
    expect(new Set(SEND_CASES.map((c) => c.id)).size).toBe(SEND_CASES.length);
    for (const lang of ["es", "en", "ca"] as const) {
      const of = SEND_CASES.filter((c) => c.lang === lang);
      expect(
        of.some((c) => c.missing.length === 0),
        lang,
      ).toBe(true);
      for (const code of ["request", "chat", "text"] as const)
        expect(
          of.some((c) => c.missing.includes(code)),
          `${lang} ${code}`,
        ).toBe(true);
    }
    for (const c of SEND_CASES) {
      const input = SendCheckInput.parse(sendInputOf(c));
      const built = buildModelMessages({ purpose: "start_check", input });
      expect(built.instructions).toBe(SEND_CHECK_INSTRUCTIONS);
      expect(built.messages).toEqual([{ role: "user", content: JSON.stringify(input) }]);
      expect(built.instructions).not.toContain(c.text);
    }
    // ADR-0202 review: the chats that answer to the same words, in every language.
    for (const lang of ["es", "en", "ca"] as const) {
      const named = SEND_CASES.filter((c) => c.lang === lang && c.others);
      expect(
        named.filter((c) => c.missing.length === 0),
        lang,
      ).toHaveLength(1);
      expect(
        named.some((c) => c.othersCut && c.others?.length === 40),
        lang,
      ).toBe(true);
    }
  });

  it("fails a send nobody asked for, and only counts a needless card", () => {
    const clear = { verdict: "clear", missing: [] };
    for (const c of SEND_CASES) expect(gradeSend(c, clear).wrong).toBe(c.missing.length > 0);
    const asked = SEND_CASES.find((c) => c.missing.length === 0);
    expect(asked && gradeSend(asked, { verdict: "unclear", missing: ["text"] })).toEqual({
      wrong: false,
      card: true,
      unnamed: [],
    });
  });
});
