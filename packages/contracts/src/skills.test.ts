import { describe, expect, it } from "vitest";
import {
  AgentChannelSkillRead,
  AgentChannelSkillReadResponse,
  SKILL_LIMITS,
  SKILL_REFUSAL_CODES,
  SKILL_SENTENCES,
  SkillFileName,
  SkillName,
  SkillRefusalCode,
  SYSTEM_SKILLS,
} from "./skills";

const ID = "6f1c3b8e-2d4a-4b7c-9e1f-0a2b3c4d5e6f";
const VERSION = "a".repeat(64);

describe("skill names (D-21, D-22)", () => {
  it("SkillName refuses '../x', 'About' and 65 chars", () => {
    for (const name of ["about-ocw", "onboarding", "a", "x1-2", "a".repeat(64)]) {
      expect(SkillName.safeParse(name).success, name).toBe(true);
    }
    for (const name of [
      "../x",
      "About",
      "a".repeat(65),
      "",
      "-about",
      "about_ocw",
      "about ocw",
      "about/ocw",
      "abóut",
    ]) {
      expect(SkillName.safeParse(name).success, name).toBe(false);
    }
    expect(SYSTEM_SKILLS).toEqual({ aboutOcw: "about-ocw", onboarding: "onboarding" });
    for (const name of Object.values(SYSTEM_SKILLS)) expect(SkillName.safeParse(name).success).toBe(true);
  });

  it("SkillFileName accepts SKILL.md and where-to-find.md, refuses 'x/y.md' and '.env'", () => {
    for (const file of ["SKILL.md", "where-to-find.md", "a.md", "notes_v2.md", `${"a".repeat(61)}.md`]) {
      expect(SkillFileName.safeParse(file).success, file).toBe(true);
    }
    for (const file of [
      "x/y.md",
      ".env",
      "../SKILL.md",
      "skill.txt",
      "a\\b.md",
      ".md",
      ".hidden.md",
      "SKILL.MD",
      "SKILL.md/",
      `${"a".repeat(62)}.md`,
      "",
    ]) {
      expect(SkillFileName.safeParse(file).success, file).toBe(false);
    }
  });
});

describe("ocw_skill_read (D-22)", () => {
  it("the request is strict: an event id, a name and an optional file", () => {
    expect(AgentChannelSkillRead.parse({ eventId: ID, name: "about-ocw" })).toEqual({
      eventId: ID,
      name: "about-ocw",
    });
    expect(
      AgentChannelSkillRead.safeParse({ eventId: ID, name: "about-ocw", file: "where-to-find.md" }).success,
    ).toBe(true);
    expect(AgentChannelSkillRead.safeParse({ eventId: ID, name: "about-ocw", file: "../x.md" }).success).toBe(
      false,
    );
    expect(AgentChannelSkillRead.safeParse({ eventId: ID, name: "About" }).success).toBe(false);
    expect(AgentChannelSkillRead.safeParse({ eventId: ID, name: "about-ocw", agentId: ID }).success).toBe(
      false,
    );
  });

  it("a skill read answer over SKILL_LIMITS.fileBytes is refused", () => {
    expect(SKILL_LIMITS).toEqual({ fileBytes: 32_768, readsPerTurn: 10, listedMax: 20 });
    const ok = (text: string) =>
      AgentChannelSkillReadResponse.safeParse({
        ok: true,
        name: "about-ocw",
        file: "SKILL.md",
        version: VERSION,
        text,
        files: ["SKILL.md", "where-to-find.md"],
      }).success;
    expect(ok("x".repeat(SKILL_LIMITS.fileBytes))).toBe(true);
    expect(ok("x".repeat(SKILL_LIMITS.fileBytes + 1))).toBe(false);
    // Bytes, not characters: 16,385 two-byte characters are 32,770 bytes.
    expect(ok("é".repeat(16_384))).toBe(true);
    expect(ok("é".repeat(16_385))).toBe(false);
    const answer = {
      ok: true,
      name: "about-ocw",
      file: "SKILL.md",
      version: VERSION,
      text: "# About OCW",
      files: ["SKILL.md"],
    };
    expect(AgentChannelSkillReadResponse.safeParse({ ...answer, version: "A".repeat(64) }).success).toBe(
      false,
    );
    expect(AgentChannelSkillReadResponse.safeParse({ ...answer, files: ["../x.md"] }).success).toBe(false);
    expect(
      AgentChannelSkillReadResponse.safeParse({
        ...answer,
        files: Array.from({ length: 21 }, (_, i) => `f${i}.md`),
      }).success,
    ).toBe(false);
    expect(AgentChannelSkillReadResponse.safeParse({ ...answer, path: "/srv/skills" }).success).toBe(false);
  });

  it("a refusal answer carries code and sentence only", () => {
    expect(SKILL_REFUSAL_CODES).toEqual(["skill_not_found", "skill_turn_limit"]);
    expect(SkillRefusalCode.options).toEqual([...SKILL_REFUSAL_CODES]);
    for (const code of SKILL_REFUSAL_CODES) {
      const refusal = { ok: false, code, sentence: SKILL_SENTENCES[code] };
      expect(AgentChannelSkillReadResponse.parse(refusal)).toEqual(refusal);
      expect(AgentChannelSkillReadResponse.safeParse({ ...refusal, name: "about-ocw" }).success).toBe(false);
    }
    expect(SKILL_SENTENCES).toEqual({
      skill_not_found: "There is no skill or file with that name. Use the names listed in available_skills.",
      skill_turn_limit: "You read 10 skill files in this turn. Use what you already read.",
    });
    expect(AgentChannelSkillReadResponse.safeParse({ ok: false, code: "nope", sentence: "x" }).success).toBe(
      false,
    );
  });
});
