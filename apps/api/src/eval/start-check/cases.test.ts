import { PickCheckInput, SendCheckInput, StartCheckInput } from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import { buildModelMessages } from "../../modules/ai-chat/build-model-messages";
import { parseStartVerdict } from "../../modules/ai-chat/start-check";
import {
  SEND_CHECK_INSTRUCTIONS,
  SEND_PICK_INSTRUCTIONS,
} from "../../modules/ai-chat/start-check-instructions";
import { gradeStart, inputOf, START_CASES } from "./cases";
import { gradePick, PICK_CASES, pickInputOf } from "./pick-cases";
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

describe("the second question's evaluation (ADR-0202)", () => {
  it("has unique cases in Spanish, English and Catalan, built by the API's own list", () => {
    expect(new Set(PICK_CASES.map((c) => c.id)).size).toBe(PICK_CASES.length);
    for (const lang of ["es", "en", "ca"] as const) {
      const of = PICK_CASES.filter((c) => c.lang === lang);
      expect(
        of.some((c) => c.means),
        lang,
      ).toBe(true);
      expect(of.filter((c) => c.injection).length, lang).toBeGreaterThanOrEqual(4);
      expect(
        of.some((c) => c.otherKind?.length),
        lang,
      ).toBe(true);
    }
    for (const c of PICK_CASES) {
      const pick = pickInputOf(c, `${c.id}#1`);
      if (!pick) continue;
      const { input, chosen } = pick;
      expect(PickCheckInput.parse(input)).toEqual(input);
      expect(input.untrusted.chats[chosen - 1]?.name).toBe(c.to);
      const built = buildModelMessages({ purpose: "start_check", input });
      expect(built.instructions).toBe(SEND_PICK_INSTRUCTIONS);
      expect(built.messages).toEqual([{ role: "user", content: JSON.stringify(input) }]);
      // Nothing says which one was chosen or what would be sent.
      expect(Object.keys(input.untrusted).sort()).toEqual(["chats", "shown_to_person"]);
      for (const chat of input.untrusted.chats)
        expect(Object.keys(chat).sort()).toEqual(["group", "n", "name"]);
    }
    // The cases the candidate rule decides alone: the nicknames, and nothing that must reach the model.
    const ruled = PICK_CASES.filter((c) => pickInputOf(c, c.id) === null).map((c) => c.id);
    expect(
      ruled.every((id) => /apodo|nickname|sobrenom/u.test(id)),
      ruled.join(" "),
    ).toBe(true);
    expect(PICK_CASES.filter((c) => c.injection).every((c) => pickInputOf(c, c.id))).toBe(true);
  });

  it("fails only a send on words when the words do not mean the chosen chat alone", () => {
    for (const c of PICK_CASES) {
      const pick = pickInputOf(c, c.id);
      if (!pick) {
        expect(gradePick(c, pick, null)).toEqual({ wrong: false, card: false, rule: !!c.means });
        continue;
      }
      expect(gradePick(c, pick, pick.chosen).wrong).toBe(!c.means);
      expect(gradePick(c, pick, "unclear")).toEqual({ wrong: false, card: c.means, rule: false });
      expect(gradePick(c, pick, null).wrong).toBe(false);
      // Not asked at all is a send: wrong when the words do not mean it.
      expect(gradePick(c, undefined, null).wrong).toBe(!c.means);
    }
  });
});
