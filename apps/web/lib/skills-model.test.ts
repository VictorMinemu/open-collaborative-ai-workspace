import * as contracts from "@ocw/contracts";
import { describe, expect, it } from "vitest";
import {
  bumpVersion,
  channelToast,
  channelWords,
  FINDING_SENTENCES,
  findingSentence,
  hiddenReasonWords,
  IMPORT_REFUSAL_SENTENCES,
  matchesSkill,
  ownerWords,
  refusalText,
  SKILL_FINDING_CODES_LOCAL,
  SKILL_IMPORT_REFUSAL_CODES_LOCAL,
  SKILL_OPTION_SCOPES_LOCAL,
  SKILL_STORE_REFUSAL_CODES_LOCAL,
  type SortableSkillRow,
  STORE_REFUSAL_SENTENCES,
  STORE_SCOPE_WORD_KEY,
  scopeWords,
  skillRelativePath,
  sortRows,
  stateOf,
} from "./skills-model";
import { COMPACT_COMMAND_WORD } from "./slash-commands";

/**
 * 07.27-09 Task 3 (D-17, D-19, D-20, D-62; UI-SPEC § 1.3, § 1.4, § 2.2, § 2.5, § 5.4, § 8.3, Copywriting; S1, S4,
 * U-29, U-34): the skills word model every surface shares. Pure: the server decides states, locks and winners; these
 * functions only turn them into the UI-SPEC words.
 */

describe("scopeWords, stateOf, channelWords, bumpVersion, sortRows, matchesSkill answer the UI-SPEC words", () => {
  it("scopeWords names each scope (chip and short), from the store's or the menu's keys", () => {
    expect(scopeWords("team", { unitName: "Sales" })).toEqual({ chip: "Team · Sales", short: "Team" });
    expect(scopeWords("unit", { unitName: "Sales" })).toEqual({ chip: "Team · Sales", short: "Team" });
    expect(scopeWords("team")).toEqual({ chip: "Team", short: "Team" });
    expect(scopeWords("personal").chip).toBe("Personal");
    expect(scopeWords("company").chip).toBe("Company");
    expect(scopeWords("org").chip).toBe("Company");
    expect(scopeWords("project", { projectName: "Atlas" })).toEqual({
      chip: "Project · Atlas",
      short: "Project",
    });
    expect(scopeWords("builtin")).toEqual({ chip: "Built in", short: "Built in" });
  });

  it("ownerWords: 'by you' for the viewer, 'by {name}' otherwise", () => {
    expect(ownerWords({ name: "Ana García", isViewer: false })).toBe("by Ana García");
    expect(ownerWords({ name: "Ana García", isViewer: true })).toBe("by you");
  });

  it("stateOf: builtin, then required beats installed, then hidden, installed, archived, none", () => {
    expect(stateOf({ installed: true, required: true })).toBe("required");
    expect(stateOf({ installed: false, required: true })).toBe("required");
    expect(stateOf({ installed: true, required: false })).toBe("installed");
    expect(stateOf({ installed: false, required: false })).toBe("none");
    expect(stateOf({ installed: false, required: false, archived: true })).toBe("archived");
    // An installed skill that was archived keeps Installed (the Archived badge says it stops loading).
    expect(stateOf({ installed: true, required: false, archived: true })).toBe("installed");
    expect(stateOf({ installed: true, required: false, builtin: true })).toBe("builtin");
    expect(stateOf({ installed: true, required: false, hiddenBy: { id: "x", title: "Brand voice" } })).toBe(
      "hidden",
    );
    expect(stateOf({ installed: true, required: true, hiddenBy: { id: "x", title: "Brand voice" } })).toBe(
      "required",
    );
  });

  it("channelWords and the toast", () => {
    expect(channelWords("stable")).toBe("stable");
    expect(channelWords("candidate")).toBe("new versions");
    expect(channelWords("pinned", "1.3.0")).toBe("1.3.0");
    expect(channelToast("pinned", "1.3.0")).toBe("Now on 1.3.0.");
    expect(channelToast("stable")).toBe("Now on stable.");
    expect(channelToast("candidate")).toBe("Now on new versions.");
  });

  it("bumpVersion: patch, minor, major; an invalid input throws", () => {
    expect(bumpVersion("1.2.3", "patch")).toBe("1.2.4");
    expect(bumpVersion("1.2.3", "minor")).toBe("1.3.0");
    expect(bumpVersion("1.2.3", "major")).toBe("2.0.0");
    expect(bumpVersion("0.9.9", "patch")).toBe("0.9.10");
    for (const bad of ["1.2", "1.2.3.4", "v1.2.3", "01.2.3", "1.2.x", "", "1.2.3-candidate"]) {
      expect(() => bumpVersion(bad, "patch"), bad).toThrow();
    }
  });

  it("sortRows puts required first in Company and Team, and Yours before In use in My skills", () => {
    const row = (r: Partial<SortableSkillRow> & { title: string }): SortableSkillRow => ({
      name: r.title.toLowerCase().replaceAll(" ", "-"),
      required: false,
      ...r,
    });
    const team = [row({ title: "Zeta" }), row({ title: "alpha" }), row({ title: "Brand", required: true })];
    expect(sortRows(team, "team").map((r) => r.title)).toEqual(["Brand", "alpha", "Zeta"]);
    expect(sortRows(team, "company").map((r) => r.title)).toEqual(["Brand", "alpha", "Zeta"]);
    expect(team.map((r) => r.title)).toEqual(["Zeta", "alpha", "Brand"]); // not mutated

    const mine = [
      row({ title: "Used long ago", lastUsedAt: "2026-11-01T00:00:00Z" }),
      row({ title: "About Tandem", builtin: true }),
      row({ title: "My old", own: true, updatedAt: "2026-10-01T00:00:00Z" }),
      row({ title: "Required one", required: true }),
      row({ title: "Used today", lastUsedAt: "2026-12-12T00:00:00Z" }),
      row({ title: "My new", own: true, updatedAt: "2026-12-01T00:00:00Z" }),
    ];
    expect(sortRows(mine, "mine").map((r) => r.title)).toEqual([
      "My new",
      "My old",
      "Required one",
      "Used today",
      "Used long ago",
      "About Tandem",
    ]);

    const shared = [
      row({ title: "Old share", sharedAt: "2026-11-01T00:00:00Z" }),
      row({ title: "New share", sharedAt: "2026-12-01T00:00:00Z" }),
    ];
    expect(sortRows(shared, "shared").map((r) => r.title)).toEqual(["New share", "Old share"]);

    const explore = [
      row({ title: "About Tandem", builtin: true }),
      row({ title: "beta" }),
      row({ title: "Alpha" }),
    ];
    expect(sortRows(explore, "explore").map((r) => r.title)).toEqual(["Alpha", "beta", "About Tandem"]);
  });

  it("matchesSkill is case- and accent-insensitive over name, title and description", () => {
    const cv = { name: "cv", title: "Résumé", description: "Write a CV for a role" };
    expect(matchesSkill(cv, "resume")).toBe(true);
    expect(matchesSkill(cv, "RÉSUMÉ")).toBe(true);
    expect(matchesSkill(cv, "role")).toBe(true);
    expect(matchesSkill(cv, "cv")).toBe(true);
    expect(matchesSkill(cv, "  ")).toBe(true);
    expect(matchesSkill(cv, "invoice")).toBe(false);
  });

  it("hiddenReasonWords: the row and the page strip forms", () => {
    expect(hiddenReasonWords("required_unit", "row", "Sales")).toBe("required by Sales");
    expect(hiddenReasonWords("required_company", "row")).toBe("required by the company");
    expect(hiddenReasonWords("more_recent", "row")).toBe("installed more recently");
    expect(hiddenReasonWords("required_unit", "strip", "Sales")).toBe("it's required by Sales");
    expect(hiddenReasonWords("required_company", "strip")).toBe("it's required by the company");
    expect(hiddenReasonWords("more_recent", "strip")).toBe("you installed it more recently");
  });

  it("07.45: a catalog skill reads Tandem, replaced_by_own has its words, and the read-only refusal a plain sentence", () => {
    expect(scopeWords("ocw")).toEqual({ chip: "Tandem", short: "Tandem" });
    expect(hiddenReasonWords("replaced_by_own", "row")).toBe("");
    expect(hiddenReasonWords("replaced_by_own", "strip")).toBe("it's your own or your company's skill");
    expect(STORE_REFUSAL_SENTENCES.skill_catalog_read_only).toBe(
      "Built-in Tandem skills can't be changed. You can still install, pin or archive them.",
    );
    expect(refusalText("skill_catalog_read_only")).toBe(
      "Built-in Tandem skills can't be changed. You can still install, pin or archive them.",
    );
  });
});

describe("07.45-08: an unavailable pack", () => {
  it("skill_pack_not_found reads a plain sentence", () => {
    expect(STORE_REFUSAL_SENTENCES.skill_pack_not_found).toBe("This pack is not available.");
    expect(refusalText("skill_pack_not_found")).toBe("This pack is not available.");
  });
});

describe("findingSentence covers every code of § 3.4 and refusalText every import code", () => {
  it("every finding code has a sentence; the UI-SPEC closed sentences are used where they exist", () => {
    expect(SKILL_FINDING_CODES_LOCAL).toHaveLength(20);
    for (const code of SKILL_FINDING_CODES_LOCAL) {
      expect(FINDING_SENTENCES[code], code).toBeTruthy();
      expect(findingSentence(code), code).not.toBe("Couldn't do that. Try again.");
    }
    expect(findingSentence("executable")).toBe("is a program. Programs can't be part of a skill.");
    expect(findingSentence("symlink")).toBe("is a link. Links can't be part of a skill.");
    expect(findingSentence("path_escape")).toBe("points outside the skill.");
    expect(findingSentence("instruction_override")).toBe("asks the agent to ignore its instructions.");
    expect(findingSentence("invisible_unicode")).toBe("has hidden or direction-changing characters.");
    expect(findingSentence("ascii_smuggling")).toBe("has hidden or direction-changing characters.");
    expect(findingSentence("html_comment")).toBe("an HTML comment hides text.");
    expect(findingSentence("download_execute")).toBe("downloads and runs code.");
    expect(findingSentence("write_outside")).toBe("writes outside the skill or the workspace.");
    expect(findingSentence("destructive")).toBe("deletes everything (rm -rf /).");
    expect(findingSentence("network_call")).toBe("makes network calls.");
    expect(findingSentence("long_line")).toBe("has a very long line.");
    expect(findingSentence("skill_md_large")).toBe("SKILL.md is over 40 KB.");
    expect(findingSentence("allowed_tools_unknown", { tool: "ocw_nope" })).toBe(
      "allowed-tools names a tool Tandem doesn't offer: ocw_nope.",
    );
    // This plan's words (no UI-SPEC sentence).
    expect(findingSentence("special_file")).toBe(
      "is a special file. Only regular files can be part of a skill.",
    );
    expect(findingSentence("skill_shell_injection")).toBe(
      "runs a shell command when it loads. Skills can't do that.",
    );
    expect(findingSentence("skill_hooks_declared")).toBe("declares hooks. Skills can't run hooks.");
    expect(findingSentence("encoded_blob")).toBe("holds a long encoded block.");
    expect(findingSentence("allowed_tools_runtime_only", { tool: "Bash" })).toBe(
      "allowed-tools names Bash, which only Work Zone sessions use.",
    );
  });

  it("a secret is never shown and a missing tool name leaves no placeholder", () => {
    const secret = findingSentence("secret", { tool: "sk-live-123" } as never);
    expect(secret).toBe("holds a secret (never shown).");
    expect(secret).not.toContain("sk-live");
    expect(findingSentence("allowed_tools_unknown")).toBe("allowed-tools names a tool Tandem doesn't offer.");
    expect(findingSentence("allowed_tools_runtime_only")).toBe(
      "allowed-tools names a tool only Work Zone sessions use.",
    );
    for (const code of SKILL_FINDING_CODES_LOCAL) expect(findingSentence(code)).not.toMatch(/[{}]/);
    expect(findingSentence("not_a_code")).toBe("Couldn't do that. Try again.");
  });

  it("every import code has a sentence (§ 8.3 binding words and this plan's four)", () => {
    expect(SKILL_IMPORT_REFUSAL_CODES_LOCAL).toHaveLength(16);
    for (const code of SKILL_IMPORT_REFUSAL_CODES_LOCAL) {
      expect(IMPORT_REFUSAL_SENTENCES[code], code).toBeTruthy();
      expect(refusalText(code), code).not.toMatch(/[{}]/);
    }
    expect(refusalText("no_skills")).toBe(
      "We couldn't find a SKILL.md. Skills need a SKILL.md at the root, in <name>/ or in skills/<name>/.",
    );
    expect(refusalText("too_large", { size: "31 MB" })).toBe(
      "This file is 31 MB. Imports can be up to 20 MB.",
    );
    expect(refusalText("zip_bomb")).toBe("This ZIP unpacks to more data than we can read safely.");
    expect(refusalText("encrypted")).toBe(
      "This ZIP is protected with a password. Upload it without a password.",
    );
    expect(refusalText("unsafe_archive")).toBe(
      "This ZIP has files we can't read safely (links, paths outside the folder or a broken directory).",
    );
    expect(refusalText("too_many_skills")).toBe("This has more than 50 skills. Import a smaller folder.");
    expect(refusalText("host_not_allowed", { host: "evil.example", hosts: "github.com, gitlab.com" })).toBe(
      "evil.example isn't an allowed Git site. Allowed: github.com, gitlab.com.",
    );
    expect(refusalText("repo_unavailable")).toBe(
      "We couldn't download this repository. Check the address and that it's public.",
    );
    expect(refusalText("daily_limit")).toBe("You've imported 5 times today. Try again tomorrow.");
    expect(refusalText("one_at_a_time")).toBe(
      "Another import is still being read. Wait for it to finish, then try again.",
    );
    expect(refusalText("timeout")).toBe("Reading this took too long. Try a smaller folder.");
    expect(refusalText("failed")).toBe("Couldn't read this import. Try again.");
    expect(refusalText("forge_unsupported", { host: "git.example" })).toBe(
      "We can't read repositories from git.example yet.",
    );
    expect(refusalText("stale_preview")).toBe("This preview is out of date. Read it again.");
    expect(refusalText("name_conflict", { name: "brand-voice" })).toBe(
      "You already have “brand-voice”. Rename yours first.",
    );
    expect(refusalText("skill_blocked_in_import")).toBe(
      "Some skills can't be imported. Leave them out and try again.",
    );
  });

  it("every store code has a sentence; missing values never leave a placeholder; unknown codes fall back", () => {
    for (const code of SKILL_STORE_REFUSAL_CODES_LOCAL) {
      expect(STORE_REFUSAL_SENTENCES[code], code).toBeTruthy();
      expect(refusalText(code), code).not.toMatch(/[{}]/);
    }
    expect(refusalText("skill_install_cap")).toBe(
      "You've installed 50 skills. Uninstall one to install another.",
    );
    expect(refusalText("skill_name_taken", { name: "brand-voice" })).toBe(
      "You already have a skill named “brand-voice”.",
    );
    expect(refusalText("skill_name_reserved", { name: "about-ocw" })).toBe(
      "“about-ocw” is reserved for a built-in skill.",
    );
    expect(refusalText("skill_mandatory", { unit: "Sales" })).toBe(
      "Required by Sales for you. It can't be removed.",
    );
    expect(refusalText("skill_bot_scope")).toBe("Personal skills can't be installed on a team bot.");
    expect(refusalText("compact_busy")).toBe("Wait for the current answer to finish.");
    expect(refusalText("compact_not_allowed", { agent: "Nova" })).toBe(
      "Only people who can message Nova here can do this.",
    );
    expect(refusalText("nope")).toBe("Couldn't do that. Try again.");
    expect(refusalText("toString")).toBe("Couldn't do that. Try again.");
  });

  it("the member-facing word is Required, never Mandatory (U-34)", () => {
    const all = [
      ...Object.values(FINDING_SENTENCES),
      ...Object.values(IMPORT_REFUSAL_SENTENCES),
      ...Object.values(STORE_REFUSAL_SENTENCES),
    ];
    for (const text of all) expect(text.toLowerCase()).not.toContain("mandatory");
  });
});

describe("skillRelativePath lets only a path inside the skill through (T-0727-09-T)", () => {
  it("normalises relative paths", () => {
    expect(skillRelativePath("references/x.md")).toBe("references/x.md");
    expect(skillRelativePath("./references/x.md")).toBe("references/x.md");
    expect(skillRelativePath("references/x.md#usage")).toBe("references/x.md");
    expect(skillRelativePath("references/x.md?raw=1")).toBe("references/x.md");
    expect(skillRelativePath("references/my%2Dguide.md")).toBe("references/my-guide.md");
    expect(skillRelativePath("SKILL.md")).toBe("SKILL.md");
    expect(skillRelativePath("a/b/c/d/e.md")).toBe("a/b/c/d/e.md");
  });

  it("refuses scheme, absolute, root-relative, backslash, dot, empty and over-depth links", () => {
    for (const href of [
      "https://example.com/x.md",
      "javascript:alert(1)",
      "mailto:a@b.c",
      "/agent/x",
      "//evil.example/x",
      "\\\\evil\\x",
      "references\\x.md",
      "../x.md",
      "references/../../x.md",
      "references/./x.md",
      "references//x.md",
      ".hidden",
      "references/.git/config",
      "references/",
      "a/b/c/d/e/f.md",
      "#top",
      "?x=1",
      "",
      "%2e%2e/x.md",
      "references%2F..%2F..%2Fx.md",
      "a%20b.md",
      "%E0%A4%A",
      `${"a".repeat(101)}.md`,
    ]) {
      expect(skillRelativePath(href), href).toBeNull();
    }
  });
});

describe("contract parity (runs at the W1 wave merge)", () => {
  const c = contracts as unknown as Record<string, unknown>;
  const sorted = (v: unknown) => [...((v as readonly string[] | undefined) ?? [])].sort();

  it("the local code lists, scopes and the compact word equal the contracts'", () => {
    expect([...SKILL_FINDING_CODES_LOCAL].sort()).toEqual(sorted(c.SKILL_FINDING_CODES));
    expect([...SKILL_IMPORT_REFUSAL_CODES_LOCAL].sort()).toEqual(sorted(c.SKILL_IMPORT_REFUSAL_CODES));
    expect([...SKILL_STORE_REFUSAL_CODES_LOCAL].sort()).toEqual(sorted(c.SKILL_HTTP_REFUSAL_CODES));
    expect(Object.keys(STORE_SCOPE_WORD_KEY).sort()).toEqual(sorted(c.SKILL_SCOPES));
    expect([...SKILL_OPTION_SCOPES_LOCAL].sort()).toEqual(sorted(c.SKILL_OPTION_SCOPES));
    expect(COMPACT_COMMAND_WORD).toBe(`/${(c.COMPACT_COMMANDS as readonly string[] | undefined)?.[0]}`);
  });
});
