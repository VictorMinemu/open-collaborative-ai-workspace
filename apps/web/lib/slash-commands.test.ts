import { describe, expect, it } from "vitest";
import {
  COMPACT_COMMAND_WORD,
  type SlashContext,
  type SlashMatch,
  type SlashSkillOption,
  slashAction,
  slashCommands,
  slashGroup,
  slashMenuKey,
  slashSkillsOffHint,
} from "./slash-commands";

/**
 * 07.26-18 (D-11, D-35, UI-SPEC § 3): the composer's slash commands as a pure model. Only the owner's chats with their
 * personal agents get the menu; the profile command is sent as a message, the import command opens the Import page.
 */

const OWNER = { personalOwner: true };
const words = (matches: SlashMatch[]) => matches.flatMap((m) => [m.name, m.alias]).sort();

describe("slashCommands", () => {
  it("'/' lists /perfil, /profile, /import, /importar for a personal owner and nothing for a team bot", () => {
    const matches = slashCommands("/", OWNER);
    expect(matches.map((m) => m.command)).toEqual(["profile", "import"]);
    expect(words(matches)).toEqual(["/import", "/importar", "/perfil", "/profile"]);
    expect(matches[0]).toEqual({
      command: "profile",
      name: "/profile",
      alias: "/perfil",
      description: "Set up my profile",
    });
    expect(matches[1]).toEqual({
      command: "import",
      name: "/import",
      alias: "/importar",
      description: "Import from another assistant",
    });
    expect(slashCommands("/", { personalOwner: false })).toEqual([]);
    expect(slashCommands("/pe", { personalOwner: false })).toEqual([]);
  });

  it("'/pe' keeps /perfil active", () => {
    expect(slashCommands("/pe", OWNER)).toEqual([
      { command: "profile", name: "/perfil", alias: "/profile", description: "Set up my profile" },
    ]);
    expect(slashCommands("/pr", OWNER)).toEqual([
      { command: "profile", name: "/profile", alias: "/perfil", description: "Set up my profile" },
    ]);
    expect(slashCommands("/perfil", OWNER).map((m) => m.name)).toEqual(["/perfil"]);
    expect(slashCommands("/IMPORTA", OWNER)).toEqual([
      {
        command: "import",
        name: "/importar",
        alias: "/import",
        description: "Import from another assistant",
      },
    ]);
    // Both words match: the English one is the name.
    expect(slashCommands("/imp", OWNER).map((m) => [m.name, m.alias])).toEqual([["/import", "/importar"]]);
    expect(slashCommands("/Import", OWNER).map((m) => m.name)).toEqual(["/import"]);
  });

  it("'/perfil now' closes the menu", () => {
    expect(slashCommands("/perfil now", OWNER)).toEqual([]);
    expect(slashCommands("/perfil\n", OWNER).map((m) => m.name)).toEqual(["/perfil"]); // trailing break is trimmed
    expect(slashCommands("/per\nfil", OWNER)).toEqual([]);
    expect(slashCommands("/pro\tfile", OWNER)).toEqual([]);
    expect(slashCommands("", OWNER)).toEqual([]);
    expect(slashCommands("   ", OWNER)).toEqual([]);
    expect(slashCommands("perfil", OWNER)).toEqual([]);
    expect(slashCommands("/x", OWNER)).toEqual([]);
    expect(slashCommands("/perfiles", OWNER)).toEqual([]);
    expect(slashCommands("//", OWNER)).toEqual([]);
  });

  it("a leading space before the slash still matches (the trimmed text rule)", () => {
    expect(slashCommands("  /pe", OWNER).map((m) => m.name)).toEqual(["/perfil"]);
    expect(slashCommands("\t/", OWNER).map((m) => m.command)).toEqual(["profile", "import"]);
  });
});

describe("slashMenuKey", () => {
  it("ArrowDown and ArrowUp move with wrapping", () => {
    expect(slashMenuKey("ArrowDown", { active: 0, count: 2 })).toEqual({ type: "move", active: 1 });
    expect(slashMenuKey("ArrowDown", { active: 1, count: 2 })).toEqual({ type: "move", active: 0 });
    expect(slashMenuKey("ArrowUp", { active: 0, count: 2 })).toEqual({ type: "move", active: 1 });
    expect(slashMenuKey("ArrowUp", { active: 1, count: 2 })).toEqual({ type: "move", active: 0 });
    expect(slashMenuKey("ArrowDown", { active: 0, count: 1 })).toEqual({ type: "move", active: 0 });
  });

  it("Enter and Tab run, Escape closes, any other key is not the menu's", () => {
    expect(slashMenuKey("Enter", { active: 0, count: 2 })).toEqual({ type: "run" });
    expect(slashMenuKey("Tab", { active: 1, count: 2 })).toEqual({ type: "run" });
    expect(slashMenuKey("Escape", { active: 0, count: 2 })).toEqual({ type: "close" });
    expect(slashMenuKey("a", { active: 0, count: 2 })).toBeNull();
    expect(slashMenuKey("ArrowLeft", { active: 0, count: 2 })).toBeNull();
    expect(slashMenuKey("Backspace", { active: 0, count: 2 })).toBeNull();
  });

  it("an empty menu takes no key", () => {
    expect(slashMenuKey("ArrowDown", { active: 0, count: 0 })).toBeNull();
    expect(slashMenuKey("Enter", { active: 0, count: 0 })).toBeNull();
    expect(slashMenuKey("Escape", { active: 0, count: 0 })).toBeNull();
  });
});

describe("slashAction", () => {
  it("profile sends the word typed, import navigates (U-13)", () => {
    const [perfil] = slashCommands("/pe", OWNER);
    const [profile, imp] = slashCommands("/", OWNER);
    if (!perfil || !profile || !imp) throw new Error("matches expected");
    expect(slashAction(perfil)).toEqual({ kind: "send", text: "/perfil" });
    expect(slashAction(profile)).toEqual({ kind: "send", text: "/profile" });
    expect(slashAction(imp)).toEqual({ kind: "navigate", command: "import" });
    const [importar] = slashCommands("/importa", OWNER);
    if (!importar) throw new Error("match expected");
    expect(slashAction(importar)).toEqual({ kind: "navigate", command: "import" });
  });
});

/**
 * 07.27-09 Task 2 (D-31, D-32; UI-SPEC § 11.1, § 11.2, § 11.4; U-21, U-23, CD-9, CD-14): the `/` menu gains `/compact` in
 * agent chats and bot DMs and, when the composer passes the conversation's skills, a Skills group after the commands.
 * A skill row inserts `/name ` and sends nothing; `/compact` is disabled while a turn runs. Without the new context
 * fields the 07.26 rows are exactly as before.
 */

const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const skill = (s: Partial<SlashSkillOption> & { name: string }): SlashSkillOption => ({
  title: s.name,
  description: "",
  scope: "personal",
  required: false,
  lastUsedAt: null,
  ...s,
});
const SKILLS: readonly SlashSkillOption[] = [
  skill({
    name: "supplier-emails",
    title: "Supplier emails",
    description: "How we write emails to suppliers",
    lastUsedAt: ago(86_400_000),
  }),
  skill({ name: "brand-voice", title: "Brand voice", scope: "company", required: true }),
  skill({ name: "zeta-notes", title: "Zeta notes", scope: "team" }),
  skill({ name: "alpha-notes", title: "Alpha notes", scope: "team" }),
  skill({ name: "canary-personal", title: "Canary", lastUsedAt: ago(3_600_000) }),
];
const names = (matches: SlashMatch[]) => matches.map((m) => m.name);

describe("with no new ctx fields the 07.26 `/perfil` and `/import` behaviour is unchanged", () => {
  it("the same rows, all in the Commands group, and the same actions", () => {
    expect(slashCommands("/", { personalOwner: false })).toEqual([]);
    const rows = slashCommands("/", OWNER);
    expect(rows.map((m) => m.command)).toEqual(["profile", "import"]);
    for (const row of rows) expect(slashGroup(row)).toBe("commands");
    expect(names(slashCommands("/pe", OWNER))).toEqual(["/perfil"]);
    expect(slashCommands("/perfil now", OWNER)).toEqual([]);
    const [profile, imp] = rows;
    if (!profile || !imp) throw new Error("rows expected");
    expect(slashAction(profile)).toEqual({ kind: "send", text: "/profile" });
    expect(slashAction(imp)).toEqual({ kind: "navigate", command: "import" });
  });
});

describe("`/compact` is listed only for bot chats and is disabled while a turn runs", () => {
  it("owner and team-bot DM contexts list it after the other commands; no bot chat, no /compact", () => {
    const owner: SlashContext = { personalOwner: true, botChat: true };
    expect(slashCommands("/", owner).map((m) => m.command)).toEqual(["profile", "import", "compact"]);
    expect(slashCommands("/", { personalOwner: false, botChat: true }).map((m) => m.command)).toEqual([
      "compact",
    ]);
    expect(slashCommands("/", OWNER).map((m) => m.command)).not.toContain("compact");
    expect(slashCommands("/co", owner).map((m) => m.command)).toEqual(["compact"]);
    expect(slashCommands("/COMPACT", owner).map((m) => m.command)).toEqual(["compact"]);
    expect(slashCommands("/compact now", owner)).toEqual([]);
  });

  it("its row has no alias (CD-14), the UI-SPEC description and runs as compact", () => {
    const [row] = slashCommands("/co", { personalOwner: false, botChat: true });
    expect(row).toEqual({
      command: "compact",
      name: COMPACT_COMMAND_WORD,
      alias: "",
      description: "Free up context in this chat",
    });
    expect(COMPACT_COMMAND_WORD).toBe("/compact");
    if (!row) throw new Error("row expected");
    expect(slashGroup(row)).toBe("commands");
    expect(slashAction(row)).toEqual({ kind: "compact" });
  });

  it("while a turn runs the row is disabled with its reason and does nothing", () => {
    const [row] = slashCommands("/compact", { personalOwner: false, botChat: true, turnRunning: true });
    if (!row) throw new Error("row expected");
    expect(row.disabled).toBe(true);
    expect(row.reason).toBe("Wait for the current answer to finish.");
    expect(slashAction(row)).toEqual({ kind: "none" });
  });
});

describe("with skills in ctx `/` lists Commands then Skills, required first, then recent, then alphabetical (CD-9)", () => {
  const ctx: SlashContext = { personalOwner: true, botChat: true, skills: SKILLS };

  it("'/' lists every command, then every skill in the decided order", () => {
    const rows = slashCommands("/", ctx);
    expect(names(rows)).toEqual([
      "/profile",
      "/import",
      "/compact",
      "/brand-voice",
      "/canary-personal",
      "/supplier-emails",
      "/alpha-notes",
      "/zeta-notes",
    ]);
    expect(rows.map(slashGroup)).toEqual([
      "commands",
      "commands",
      "commands",
      "skills",
      "skills",
      "skills",
      "skills",
      "skills",
    ]);
    const brand = rows.find((m) => m.name === "/brand-voice");
    expect(brand).toEqual({
      command: "skill",
      name: "/brand-voice",
      alias: "",
      description: "",
      skill: SKILLS[1],
    });
  });

  it("'/su' lists supplier-emails first; a team bot DM lists /compact and the skills", () => {
    expect(names(slashCommands("/su", ctx))).toEqual(["/supplier-emails"]);
    expect(
      names(slashCommands("/", { personalOwner: false, botChat: true, skills: SKILLS })).slice(0, 2),
    ).toEqual(["/compact", "/brand-voice"]);
  });

  it("name-prefix matches come before title or description matches, case- and accent-insensitive", () => {
    const more = [
      ...SKILLS,
      skill({ name: "email-signature", title: "Signature" }),
      skill({ name: "proveedores", title: "Proveedores", description: "Correos a proveedores" }),
      skill({ name: "cv", title: "Résumé", description: "Write a CV" }),
    ];
    const c: SlashContext = { personalOwner: false, skills: more };
    expect(names(slashCommands("/email", c))).toEqual(["/email-signature", "/supplier-emails"]);
    expect(names(slashCommands("/Email", c))).toEqual(["/email-signature", "/supplier-emails"]);
    expect(names(slashCommands("/correo", c))).toEqual(["/proveedores"]);
    expect(names(slashCommands("/CORREOS", c))).toEqual(["/proveedores"]);
    expect(names(slashCommands("/resume", c))).toEqual(["/cv"]);
    expect(names(slashCommands("/résumé", c))).toEqual(["/cv"]);
  });

  it("a draft with a space or no match in either group closes the menu", () => {
    expect(slashCommands("/supplier-emails write to Ana", ctx)).toEqual([]);
    expect(slashCommands("/nothing-here", ctx)).toEqual([]);
    expect(slashCommands("supplier", ctx)).toEqual([]);
    expect(slashCommands("", ctx)).toEqual([]);
  });
});

describe("choosing a skill gives {kind:'insert', text:'/name '} and sends nothing (U-21)", () => {
  it("inserts the skill word and a space", () => {
    const [row] = slashCommands("/supplier", { personalOwner: false, skills: SKILLS });
    if (!row) throw new Error("row expected");
    expect(slashAction(row)).toEqual({ kind: "insert", text: "/supplier-emails " });
  });
});

describe("AI chats: the Skills group only, and the skills-off hint", () => {
  it("with Skills on, '/' lists skills only (no commands, no /compact)", () => {
    const on: SlashContext = { personalOwner: false, aiChat: true, skillsOn: true, skills: SKILLS };
    const rows = slashCommands("/", on);
    expect(rows.map(slashGroup).every((g) => g === "skills")).toBe(true);
    expect(rows).toHaveLength(SKILLS.length);
    expect(slashCommands("/", { ...on, personalOwner: true, botChat: true })).toHaveLength(SKILLS.length);
    expect(slashSkillsOffHint("/", on)).toBe(false);
  });

  it("with Skills off nothing is listed and the hint shows for a slash word when there are skills", () => {
    const off: SlashContext = { personalOwner: false, aiChat: true, skillsOn: false, skills: SKILLS };
    expect(slashCommands("/", off)).toEqual([]);
    expect(slashSkillsOffHint("/", off)).toBe(true);
    expect(slashSkillsOffHint("/sup", off)).toBe(true);
    expect(slashSkillsOffHint("/", { ...off, skills: [] })).toBe(false);
    expect(slashSkillsOffHint("/", { ...off, skills: undefined })).toBe(false);
    expect(slashSkillsOffHint("hello", off)).toBe(false);
    expect(slashSkillsOffHint("/sup now", off)).toBe(false);
    expect(slashSkillsOffHint("/", { ...off, skillsOn: true })).toBe(false);
    expect(slashSkillsOffHint("/", { personalOwner: true, botChat: true, skills: SKILLS })).toBe(false);
  });
});
