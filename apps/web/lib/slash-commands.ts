import { IMPORT_COMMANDS, PROFILE_COMMANDS } from "@ocw/contracts";

/**
 * 07.26 (D-11, D-35, UI-SPEC § 3, U-13): the slash commands of the composer in the owner's chats with their personal
 * agents. Pure: the composer (plan 31) asks `slashCommands` what to list, `slashMenuKey` what a key does while the menu
 * is open and `slashAction` what running a row does. The command words are the contracts' (never retyped here).
 */

export type SlashCommandId = "profile" | "import";

/** One row of the Commands listbox: `name` is the word being typed (the English one when both match). */
export interface SlashMatch {
  command: SlashCommandId;
  name: string;
  alias: string;
  description: string;
}

const [PERFIL, PROFILE] = PROFILE_COMMANDS;
const [IMPORT, IMPORTAR] = IMPORT_COMMANDS;

interface CommandRow {
  command: SlashCommandId;
  english: string;
  other: string;
  description: string;
}

/** The menu's rows in their order: profile first. English word first, the other word second. */
const COMMANDS: readonly CommandRow[] = [
  { command: "profile", english: PROFILE, other: PERFIL, description: "Set up my profile" },
  { command: "import", english: IMPORT, other: IMPORTAR, description: "Import from another assistant" },
];

/**
 * The rows for `draft`. The menu is open only when the trimmed draft starts with `/` and holds no space or line break,
 * only for the owner of a personal agent (team bots, channels and AI chats never get it, D-11), and only while a
 * command's word starts with it (case-insensitive). An empty list means the menu is closed: the draft is an ordinary
 * message.
 */
export function slashCommands(draft: string, ctx: { personalOwner: boolean }): SlashMatch[] {
  if (!ctx.personalOwner) return [];
  const typed = draft.trim().toLowerCase();
  if (!typed.startsWith("/") || /\s/u.test(typed)) return [];
  const out: SlashMatch[] = [];
  for (const c of COMMANDS) {
    // The English word names the row unless only the other word matches what is typed (`/pe` → `/perfil`).
    const english = c.english.startsWith(typed);
    if (!english && !c.other.startsWith(typed)) continue;
    const [name, alias] = english ? [c.english, c.other] : [c.other, c.english];
    out.push({ command: c.command, name, alias, description: c.description });
  }
  return out;
}

export type SlashMenuKey = { type: "move"; active: number } | { type: "run" } | { type: "close" } | null;

/**
 * What a key does while the menu shows `count` rows: ↑/↓ move with wrapping, Enter and Tab run the active row, Escape
 * closes the menu and keeps the draft. Null = the key is not the menu's (the composer handles it as usual).
 */
export function slashMenuKey(
  key: string,
  { active, count }: { active: number; count: number },
): SlashMenuKey {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowDown":
      return { type: "move", active: (active + 1) % count };
    case "ArrowUp":
      return { type: "move", active: (active - 1 + count) % count };
    case "Enter":
    case "Tab":
      return { type: "run" };
    case "Escape":
      return { type: "close" };
    default:
      return null;
  }
}

export type SlashAction = { kind: "send"; text: string } | { kind: "navigate"; command: "import" };

/**
 * Running a row: the profile command is sent as the person's message with the word they typed (the API restarts the
 * interview, D-11); the import command opens the Import page and sends nothing (U-13).
 */
export function slashAction(match: SlashMatch): SlashAction {
  return match.command === "profile"
    ? { kind: "send", text: match.name }
    : { kind: "navigate", command: "import" };
}
