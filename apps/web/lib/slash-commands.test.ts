import { describe, expect, it } from "vitest";
import { type SlashMatch, slashAction, slashCommands, slashMenuKey } from "./slash-commands";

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
