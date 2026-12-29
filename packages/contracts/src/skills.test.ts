import { describe, expect, it } from "vitest";
import {
  AgentChannelSkillDraft,
  AgentChannelSkillDraftResponse,
  AgentChannelSkillFind,
  AgentChannelSkillFindResponse,
  AgentChannelSkillRead,
  AgentChannelSkillReadResponse,
  SKILL_CATALOG_HINT_SENTENCE,
  SKILL_CHANNELS,
  SKILL_FIND_CARD_OUTCOMES,
  SKILL_FIND_LIMITS,
  SKILL_FIND_REFUSAL_SENTENCES,
  SKILL_FIND_REFUSALS,
  SKILL_FIND_SENTENCES,
  SKILL_LIMITS,
  SKILL_REFUSAL_CODES,
  SKILL_SCOPES,
  SKILL_SENTENCES,
  SkillChannel,
  SkillFileName,
  SkillName,
  SkillPath,
  SkillRefusalCode,
  SkillScope,
  STORE_SKILL_LIMITS,
  StoreSkillName,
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
    expect(SYSTEM_SKILLS).toEqual({
      aboutOcw: "about-ocw",
      ocwMemory: "ocw-memory",
      onboarding: "onboarding",
    });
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

  // 07.27 (D-49) widened the answer from SKILL_LIMITS.fileBytes (32 KiB) to STORE_SKILL_LIMITS.readBytes (64 KiB) and the
  // file list from 20 flat `.md` names to 100 `SkillPath`s; the 07.26 shape checks below are otherwise unchanged.
  it("a skill read answer over STORE_SKILL_LIMITS.readBytes is refused", () => {
    expect(SKILL_LIMITS).toEqual({ fileBytes: 32_768, readsPerTurn: 10, listedMax: 30 });
    const ok = (text: string) =>
      AgentChannelSkillReadResponse.safeParse({
        ok: true,
        name: "about-ocw",
        file: "SKILL.md",
        version: VERSION,
        text,
        files: ["SKILL.md", "where-to-find.md"],
      }).success;
    expect(ok("x".repeat(STORE_SKILL_LIMITS.readBytes))).toBe(true);
    expect(ok("x".repeat(STORE_SKILL_LIMITS.readBytes + 1))).toBe(false);
    // Bytes, not characters: 32,769 two-byte characters are 65,538 bytes.
    expect(ok("é".repeat(32_768))).toBe(true);
    expect(ok("é".repeat(32_769))).toBe(false);
    const answer = {
      ok: true,
      name: "about-ocw",
      file: "SKILL.md",
      version: VERSION,
      text: "# About Tandem",
      files: ["SKILL.md"],
    };
    expect(AgentChannelSkillReadResponse.safeParse({ ...answer, version: "A".repeat(64) }).success).toBe(
      false,
    );
    expect(AgentChannelSkillReadResponse.safeParse({ ...answer, files: ["../x.md"] }).success).toBe(false);
    expect(
      AgentChannelSkillReadResponse.safeParse({
        ...answer,
        files: Array.from({ length: STORE_SKILL_LIMITS.files + 1 }, (_, i) => `f${i}.md`),
      }).success,
    ).toBe(false);
    expect(AgentChannelSkillReadResponse.safeParse({ ...answer, path: "/srv/skills" }).success).toBe(false);
  });

  it("a refusal answer carries code and sentence only", () => {
    // 07.27 (D-11, D-12, D-22) appended seven codes; the two 07.26 codes keep their place and their sentences.
    expect(SKILL_REFUSAL_CODES.slice(0, 2)).toEqual(["skill_not_found", "skill_turn_limit"]);
    expect(SkillRefusalCode.options).toEqual([...SKILL_REFUSAL_CODES]);
    for (const code of SKILL_REFUSAL_CODES) {
      const refusal = { ok: false, code, sentence: SKILL_SENTENCES[code] };
      expect(AgentChannelSkillReadResponse.parse(refusal)).toEqual(refusal);
      expect(AgentChannelSkillReadResponse.safeParse({ ...refusal, name: "about-ocw" }).success).toBe(false);
    }
    expect(SKILL_SENTENCES).toMatchObject({
      skill_not_found: "There is no skill or file with that name. Use the names listed in available_skills.",
      skill_turn_limit: "You read 10 skill files in this turn. Use what you already read.",
    });
    expect(AgentChannelSkillReadResponse.safeParse({ ok: false, code: "nope", sentence: "x" }).success).toBe(
      false,
    );
  });
});

describe("store skills (07.27)", () => {
  it("StoreSkillName refuses a trailing dash and a double dash that SkillName accepts", () => {
    for (const name of ["supplier-", "a--b", "x-y--z"]) {
      expect(SkillName.safeParse(name).success, name).toBe(true);
      expect(StoreSkillName.safeParse(name).success, name).toBe(false);
    }
    for (const name of ["supplier-emails", "about-ocw", "onboarding", "a", "a1-b2-c3", "a".repeat(64)]) {
      expect(SkillName.safeParse(name).success, name).toBe(true);
      expect(StoreSkillName.safeParse(name).success, name).toBe(true);
    }
    for (const name of ["a".repeat(65), "-a", "A", "a_b", ""]) {
      expect(SkillName.safeParse(name).success, name).toBe(false);
      expect(StoreSkillName.safeParse(name).success, name).toBe(false);
    }
  });

  it("SkillPath accepts `references/a.md` and `scripts/x/y/z/run.sh` and refuses `../a`, `/etc/x`, `a//b`, `.git/config`, five folders and a 101-character segment", () => {
    for (const path of [
      "references/a.md",
      "scripts/x/y/z/run.sh",
      "SKILL.md",
      "assets/logo.png",
      "a",
      `${"a".repeat(100)}`,
      "a/b/c/d/e.md",
      "Notes_v2.final-1.txt",
    ]) {
      expect(SkillPath.safeParse(path).success, path).toBe(true);
    }
    for (const path of [
      "../a",
      "/etc/x",
      "a//b",
      ".git/config",
      "a/b/c/d/e/f.md",
      `${"a".repeat(101)}`,
      `x/${"a".repeat(101)}`,
      "a\\b",
      "a/./b",
      "a/../b",
      "",
      "a/",
      "/",
      ".env",
      "a/.hidden",
      "a\u0000b",
      "a b.md",
      "C:/x",
      `${"a/".repeat(127)}a`,
    ]) {
      expect(SkillPath.safeParse(path).success, JSON.stringify(path)).toBe(false);
    }
    // The refusal never echoes the value it refused.
    const refused = SkillPath.safeParse("../secret-place");
    expect(JSON.stringify(refused.error?.issues ?? [])).not.toContain("secret-place");
    // Every 07.26 file name is a store path too.
    for (const file of ["SKILL.md", "where-to-find.md", `${"a".repeat(61)}.md`]) {
      expect(SkillFileName.safeParse(file).success).toBe(true);
      expect(SkillPath.safeParse(file).success).toBe(true);
    }
  });

  it("STORE_SKILL_LIMITS equals the D-49 numbers", () => {
    expect(STORE_SKILL_LIMITS).toEqual({
      files: 100,
      depth: 4,
      textBytes: 262_144,
      binaryBytes: 1_048_576,
      versionBytes: 5_242_880,
      listed: 30,
      readBytes: 65_536,
      draftFiles: 20,
      draftFileBytes: 65_536,
      draftsPerDay: 10,
      draftsPerTurn: 1,
      personalSkills: 100,
      installs: 50,
      installRows: 100,
      mandatoryEffective: 15,
      shareGrantees: 50,
      versions: 200,
      importBytes: 20_971_520,
      importSkills: 50,
      importsPerDay: 5,
      descriptionMax: 1024,
      listingDescription: 300,
      compatibilityMax: 500,
      changelogMin: 3,
      changelogMax: 200,
      titleMax: 120,
      reviewDays: 14,
      draftDays: 14,
      skillMdWarnBytes: 40_960,
      longLine: 2000,
      encodedBlobBytes: 1024,
    });
    expect(SKILL_LIMITS).toEqual({ fileBytes: 32_768, readsPerTurn: 10, listedMax: 30 });
    expect(SKILL_SCOPES).toEqual(["personal", "unit", "org", "project"]);
    expect(SkillScope.options).toEqual([...SKILL_SCOPES]);
    expect(SKILL_CHANNELS).toEqual(["stable", "candidate"]);
    expect(SkillChannel.options).toEqual([...SKILL_CHANNELS]);
  });

  const READ = {
    ok: true,
    name: "supplier-emails",
    file: "references/tone.md",
    version: VERSION,
    text: "# Tone",
    files: ["SKILL.md", "references/tone.md", "scripts/draft.py"],
  };
  const readOk = (patch: Record<string, unknown>) =>
    AgentChannelSkillReadResponse.safeParse({ ...READ, ...patch }).success;

  it("a read answer over 64 KiB is refused and `nextOffset` must be positive", () => {
    expect(readOk({ text: "x".repeat(65_536) })).toBe(true);
    expect(readOk({ text: "x".repeat(65_537) })).toBe(false);
    expect(readOk({ nextOffset: 0 })).toBe(false);
    expect(readOk({ nextOffset: 1 })).toBe(true);
    expect(readOk({ nextOffset: 1.5 })).toBe(false);
    expect(readOk({ untrusted: true })).toBe(true);
    const copied = { dir: "/workspace/.skills/supplier-emails/", files: 3, bytes: 4096 };
    expect(readOk({ copied })).toBe(true);
    expect(readOk({ copied: { ...copied, dir: "/workspace/.skills/../etc/" } })).toBe(false);
    expect(readOk({ copied: { ...copied, dir: "/home/me/.skills/supplier-emails/" } })).toBe(false);
    expect(readOk({ copied: { ...copied, dir: "/workspace/.skills/supplier-emails" } })).toBe(false);
    expect(readOk({ copied: { ...copied, files: 0 } })).toBe(false);
    expect(readOk({ copied: { ...copied, files: 101 } })).toBe(false);
    expect(readOk({ copied: { ...copied, bytes: -1 } })).toBe(false);
    expect(readOk({ copied: { ...copied, path: "/srv" } })).toBe(false);
    expect(readOk({ file: "../x.md" })).toBe(false);
    expect(readOk({ files: ["SKILL.md", "/etc/passwd"] })).toBe(false);
    // The widened request: any SkillPath, a non-negative offset, toSandbox.
    const req = (patch: Record<string, unknown>) =>
      AgentChannelSkillRead.safeParse({ eventId: ID, name: "supplier-emails", ...patch }).success;
    expect(req({ file: "scripts/x/y/z/run.sh", offset: 0, toSandbox: true })).toBe(true);
    expect(req({ offset: 65_536 })).toBe(true);
    expect(req({ offset: -1 })).toBe(false);
    expect(req({ offset: 1.5 })).toBe(false);
    expect(req({ toSandbox: "yes" })).toBe(false);
    expect(req({ file: ".git/config" })).toBe(false);
  });

  const DRAFT = {
    eventId: ID,
    name: "supplier-emails",
    description: "How we write to suppliers.",
    body: "# Supplier emails\n\nBe brief.\n",
  };
  const draftOk = (patch: Record<string, unknown>) =>
    AgentChannelSkillDraft.safeParse({ ...DRAFT, ...patch }).success;
  const files = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ path: `references/f${i}.md`, text: "x" }));

  it("AgentChannelSkillDraft refuses 21 extra files, a file over 64 KiB and a changelog of 2 characters", () => {
    expect(AgentChannelSkillDraft.parse(DRAFT)).toEqual(DRAFT);
    expect(draftOk({ files: files(20) })).toBe(true);
    expect(draftOk({ files: files(21) })).toBe(false);
    expect(draftOk({ files: [{ path: "references/big.md", text: "x".repeat(65_536) }] })).toBe(true);
    expect(draftOk({ files: [{ path: "references/big.md", text: "x".repeat(65_537) }] })).toBe(false);
    expect(draftOk({ files: [{ path: "references/big.md", text: "é".repeat(32_769) }] })).toBe(false);
    expect(draftOk({ changelog: "ab" })).toBe(false);
    expect(draftOk({ changelog: "abc" })).toBe(true);
    expect(draftOk({ changelog: "x".repeat(200) })).toBe(true);
    expect(draftOk({ changelog: "x".repeat(201) })).toBe(false);
    expect(draftOk({ body: "x".repeat(65_537) })).toBe(false);
    expect(draftOk({ description: "" })).toBe(false);
    expect(draftOk({ description: "x".repeat(1025) })).toBe(false);
    expect(draftOk({ title: "x".repeat(120), skillId: ID })).toBe(true);
    expect(draftOk({ title: "x".repeat(121) })).toBe(false);
    expect(draftOk({ title: "" })).toBe(false);
    // A duplicated path (also only by case), an extra SKILL.md, an unknown key, a double-dash name.
    expect(
      draftOk({
        files: [
          { path: "references/a.md", text: "1" },
          { path: "references/a.md", text: "2" },
        ],
      }),
    ).toBe(false);
    expect(
      draftOk({
        files: [
          { path: "references/a.md", text: "1" },
          { path: "references/A.md", text: "2" },
        ],
      }),
    ).toBe(false);
    expect(draftOk({ files: [{ path: "SKILL.md", text: "x" }] })).toBe(false);
    expect(draftOk({ files: [{ path: "skill.md", text: "x" }] })).toBe(false);
    expect(draftOk({ files: [{ path: "../x.md", text: "x" }] })).toBe(false);
    expect(draftOk({ files: [{ path: "references/a.md", text: "x", kind: "binary" }] })).toBe(false);
    expect(draftOk({ tainted: true })).toBe(false);
    expect(draftOk({ name: "a--b" })).toBe(false);
    expect(draftOk({ name: "supplier-" })).toBe(false);
    expect(draftOk({ skillId: "nope" })).toBe(false);
  });

  it("the draft answer is pending or blocked, or a refusal with its fixed sentence", () => {
    const ok = { ok: true, draftId: ID, messageId: ID, state: "pending" };
    expect(AgentChannelSkillDraftResponse.parse(ok)).toEqual(ok);
    expect(AgentChannelSkillDraftResponse.safeParse({ ...ok, state: "blocked" }).success).toBe(true);
    expect(AgentChannelSkillDraftResponse.safeParse({ ...ok, state: "saved" }).success).toBe(false);
    expect(AgentChannelSkillDraftResponse.safeParse({ ...ok, name: "x" }).success).toBe(false);
    const refusal = {
      ok: false,
      code: "skill_draft_turn_limit",
      sentence: SKILL_SENTENCES.skill_draft_turn_limit,
    };
    expect(AgentChannelSkillDraftResponse.parse(refusal)).toEqual(refusal);
    expect(AgentChannelSkillDraftResponse.safeParse({ ...refusal, code: "skill_blocked" }).success).toBe(
      false,
    );
  });

  it("every SKILL_REFUSAL_CODES entry has one fixed sentence without a placeholder", () => {
    expect(SKILL_REFUSAL_CODES).toEqual([
      "skill_not_found",
      "skill_turn_limit",
      "skill_audience_too_wide",
      "skill_invalid",
      "skill_name_reserved",
      "skill_not_maintainer",
      "skill_draft_turn_limit",
      "skill_draft_daily_limit",
      "sandbox_unavailable",
      "skill_draft_unavailable",
      "skill_catalog_read_only",
      "skill_required",
      "skill_change_not_found",
      "skill_nothing_to_undo",
    ]);
    expect(SkillRefusalCode.options).toEqual([...SKILL_REFUSAL_CODES]);
    expect(Object.keys(SKILL_SENTENCES)).toEqual([...SKILL_REFUSAL_CODES]);
    for (const code of SKILL_REFUSAL_CODES) {
      const sentence = SKILL_SENTENCES[code];
      expect(sentence.length, code).toBeGreaterThan(0);
      expect(sentence.length, code).toBeLessThanOrEqual(300);
      expect(sentence, code).not.toMatch(/[{}<$]/);
    }
    expect(SKILL_SENTENCES).toEqual({
      skill_not_found: "There is no skill or file with that name. Use the names listed in available_skills.",
      skill_turn_limit: "You read 10 skill files in this turn. Use what you already read.",
      skill_audience_too_wide:
        "Someone in this conversation can't read that skill, so it can't be used here.",
      skill_invalid:
        "That skill draft is not valid. Keep the name, description and files within the limits and try again.",
      skill_name_reserved: "That name belongs to a built-in skill. Choose another name.",
      skill_not_maintainer:
        "You can only update a skill the person you work for maintains. Draft a new skill instead.",
      skill_draft_turn_limit: "You already drafted a skill in this turn. Wait for the person's answer.",
      skill_draft_daily_limit: "You drafted 10 skills today for this person. Try again tomorrow.",
      sandbox_unavailable:
        "There is no sandbox for this conversation, so the skill can't be copied there. Read its files instead.",
      skill_draft_unavailable:
        "Drafting a skill isn't possible in this turn. Nothing was drafted. Ask the person to request it again in a new message.",
      skill_catalog_read_only:
        "That is a built-in Tandem skill, so it can't be changed. Draft a new skill with another name instead.",
      skill_required:
        "The person's team requires that skill, so a copy of their own would not apply and nothing changed. Tell them that the people who maintain it can change it on its page.",
      skill_change_not_found:
        "The text to replace is not in that file exactly once, so nothing changed. Read the skill and copy the exact text, or leave find out to add the text at the end.",
      skill_nothing_to_undo:
        "There is no earlier version of that skill to go back to. If it was just created, the person can undo it on its receipt in the chat.",
    });
  });

  it("the 07.26 read request without offset or toSandbox still parses", () => {
    expect(AgentChannelSkillRead.parse({ eventId: ID, name: "about-ocw" })).toEqual({
      eventId: ID,
      name: "about-ocw",
    });
    expect(AgentChannelSkillRead.parse({ eventId: ID, name: "about-ocw", file: "SKILL.md" })).toEqual({
      eventId: ID,
      name: "about-ocw",
      file: "SKILL.md",
    });
    const answer = {
      ok: true,
      name: "about-ocw",
      file: "SKILL.md",
      version: VERSION,
      text: "x".repeat(32_768),
      files: ["SKILL.md"],
    };
    expect(AgentChannelSkillReadResponse.parse(answer)).toEqual(answer);
  });
});

describe("ocw_skill_find (07.45 D-23, D-24, D-27, D-32)", () => {
  const body = { eventId: ID, agentId: ID, query: "write a sales follow-up email" };
  const result = {
    name: "sales-follow-up",
    title: "Sales follow-up",
    description: "Write a short follow-up after a sales call.",
    pack: { id: "sales", title: "Sales" },
  };

  it("SKILL_FIND_LIMITS are the D-24 and D-32 numbers", () => {
    expect(SKILL_FIND_LIMITS).toEqual({
      perTurn: 3,
      cardsPerTurn: 1,
      cardsPerDay: 10,
      results: 5,
      cardItems: 3,
      queryChars: 200,
      roleHintChars: 200,
      reasonChars: 160,
    });
    expect(Object.isFrozen(SKILL_FIND_LIMITS)).toBe(true);
  });

  it("the input is { eventId, agentId, query } plus optional roleHint and reason, trimmed and bounded", () => {
    expect(AgentChannelSkillFind.parse(body)).toEqual(body);
    const full = AgentChannelSkillFind.parse({
      ...body,
      query: "  pipeline review  ",
      roleHint: "  account executive ",
      reason: " You review your pipeline every Monday. ",
    });
    expect(full).toEqual({
      ...body,
      query: "pipeline review",
      roleHint: "account executive",
      reason: "You review your pipeline every Monday.",
    });
    expect(AgentChannelSkillFind.safeParse({ ...body, query: "x".repeat(200) }).success).toBe(true);
    expect(AgentChannelSkillFind.safeParse({ ...body, roleHint: "x".repeat(200) }).success).toBe(true);
    expect(AgentChannelSkillFind.safeParse({ ...body, reason: "x".repeat(160) }).success).toBe(true);
  });

  it("refuses an empty query, the over-long fields, a missing id and any extra key", () => {
    const bad = (v: unknown) => AgentChannelSkillFind.safeParse(v).success;
    expect(bad({ ...body, query: "" })).toBe(false);
    expect(bad({ ...body, query: "   " })).toBe(false);
    expect(bad({ ...body, query: "x".repeat(201) })).toBe(false);
    expect(bad({ ...body, roleHint: "x".repeat(201) })).toBe(false);
    expect(bad({ ...body, reason: "x".repeat(161) })).toBe(false);
    expect(bad({ eventId: ID, query: "x" })).toBe(false);
    expect(bad({ ...body, agentId: "nope" })).toBe(false);
    expect(bad({ ...body, install: true })).toBe(false);
    expect(bad({ ...body, userId: ID })).toBe(false);
  });

  it("the answer carries at most five results, a closed card outcome and its fixed sentence", () => {
    expect([...SKILL_FIND_CARD_OUTCOMES]).toEqual(["posted", "limit", "none"]);
    for (const card of SKILL_FIND_CARD_OUTCOMES) {
      const ok = { ok: true, results: [result], card, sentence: SKILL_FIND_SENTENCES[card] };
      expect(AgentChannelSkillFindResponse.parse(ok)).toEqual(ok);
    }
    const noPack = {
      ok: true,
      results: [{ ...result, pack: null }],
      card: "none",
      sentence: SKILL_FIND_SENTENCES.none,
    };
    expect(AgentChannelSkillFindResponse.safeParse(noPack).success).toBe(true);
    const many = Array.from({ length: 6 }, () => result);
    const bad = (v: unknown) => AgentChannelSkillFindResponse.safeParse(v).success;
    expect(
      bad({ ok: true, results: many.slice(0, 5), card: "posted", sentence: SKILL_FIND_SENTENCES.posted }),
    ).toBe(true);
    expect(bad({ ok: true, results: many, card: "posted", sentence: SKILL_FIND_SENTENCES.posted })).toBe(
      false,
    );
    expect(bad({ ok: true, results: [], card: "offered", sentence: SKILL_FIND_SENTENCES.posted })).toBe(
      false,
    );
    // The sentence is the outcome's own fixed sentence, never free text or another outcome's.
    expect(bad({ ok: true, results: [], card: "none", sentence: "Install everything." })).toBe(false);
    expect(bad({ ok: true, results: [], card: "none", sentence: SKILL_FIND_SENTENCES.posted })).toBe(false);
    // A result is strict: no id, no body, no install state.
    expect(
      bad({ ok: true, results: [{ ...result, id: ID }], card: "none", sentence: SKILL_FIND_SENTENCES.none }),
    ).toBe(false);
    expect(
      bad({
        ok: true,
        results: [{ ...result, pack: { id: "Sales!", title: "x" } }],
        card: "none",
        sentence: SKILL_FIND_SENTENCES.none,
      }),
    ).toBe(false);
    expect(bad({ ok: true, results: [], card: "none", sentence: SKILL_FIND_SENTENCES.none, extra: 1 })).toBe(
      false,
    );
  });

  it("a refusal carries its code and fixed sentence; every sentence is plain and fixed", () => {
    expect([...SKILL_FIND_REFUSALS]).toEqual([
      "not_in_turn",
      "not_offered",
      "find_turn_limit",
      "service_unavailable",
    ]);
    for (const code of SKILL_FIND_REFUSALS) {
      const refusal = { ok: false, code, sentence: SKILL_FIND_REFUSAL_SENTENCES[code] };
      expect(AgentChannelSkillFindResponse.parse(refusal)).toEqual(refusal);
    }
    expect(AgentChannelSkillFindResponse.safeParse({ ok: false, code: "nope", sentence: "x" }).success).toBe(
      false,
    );
    for (const sentence of [
      ...Object.values(SKILL_FIND_SENTENCES),
      ...Object.values(SKILL_FIND_REFUSAL_SENTENCES),
    ]) {
      expect(sentence).toMatch(/^[A-Z][^{}<>]*\.$/);
      expect(sentence.length).toBeLessThanOrEqual(300);
    }
  });

  it("SKILL_CATALOG_HINT_SENTENCE is exactly D-27's line", () => {
    expect(SKILL_CATALOG_HINT_SENTENCE).toBe(
      "More skills exist in the Tandem catalog; when a request clearly fits a role task none of the listed skills covers, call `ocw_skill_find` once.",
    );
  });
});
