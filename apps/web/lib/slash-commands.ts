import { IMPORT_COMMANDS, PROFILE_COMMANDS } from "@ocw/contracts";

/**
 * 07.26 (D-11, D-35, UI-SPEC § 3, U-13) and 07.27 (D-31, D-32, UI-SPEC § 11, U-21, U-23, CD-9, CD-14): the `/` menu of
 * the composer. Pure: the composer asks `slashCommands` what to list, `slashMenuKey` what a key does while the menu is
 * open and `slashAction` what running a row does.
 *
 * Two groups. **Commands**: `/profile` and `/import` in the owner's chats with their personal agents (their words are
 * the contracts', never retyped here), and `/compact` in agent chats and bot DMs. `/compact` is this file's literal
 * (`COMPACT_COMMAND_WORD`) because the contracts' `COMPACT_COMMANDS` lands in the same wave; a parity case compares them.
 * **Skills**: the conversation's skills as the server listed them, when the composer passes them. The web decides
 * nothing: which skills show is the server's answer; this file only matches and orders them.
 */

export type SlashCommandId = "profile" | "import" | "compact" | "skill";

/** The menu's two groups, in their order. */
export type SlashGroup = "commands" | "skills";

/** The scope of a skill as the menu names it ("Personal", "Team", "Company", "Project", "Built in", "OCW"). */
export type SlashSkillScope = "personal" | "team" | "company" | "project" | "builtin" | "ocw";

/** One skill the server lists for this conversation (structural: the contracts' `SkillOption` fits it). */
export interface SlashSkillOption {
  name: string;
  title: string;
  description: string;
  scope: SlashSkillScope;
  required: boolean;
  /** When the person last used it (ISO), null when never. */
  lastUsedAt: string | null;
}

/**
 * One row of the listbox: `name` is the word being typed (the English one when both match; `/{name}` for a skill),
 * `alias` the other word or "". A disabled row (`/compact` while a turn runs) carries its `reason`; a skill row its
 * `skill`. The group follows from `command` (`slashGroup`).
 */
export interface SlashMatch {
  command: SlashCommandId;
  name: string;
  alias: string;
  description: string;
  disabled?: boolean;
  reason?: string;
  skill?: SlashSkillOption;
}

/**
 * Where the composer is. Only `personalOwner` is the 07.26 context; every other field is optional, so a composer that
 * passes none lists exactly the 07.26 rows.
 */
export interface SlashContext {
  /** The owner's chat with their personal agent: `/profile` and `/import`. */
  personalOwner: boolean;
  /** An agent chat or a bot DM: `/compact` (D-32). */
  botChat?: boolean;
  /** An AI chat: no commands; skills only while `skillsOn`. */
  aiChat?: boolean;
  /** The AI chat's Skills tool is on. */
  skillsOn?: boolean;
  /** The conversation's skills as the server listed them (audience rule applied there). */
  skills?: readonly SlashSkillOption[];
  /** A turn is running in this conversation: `/compact` is disabled. */
  turnRunning?: boolean;
}

/** The compact command's word (CD-14: no other word). Equal to `/` + the contracts' `COMPACT_COMMANDS[0]`. */
export const COMPACT_COMMAND_WORD = "/compact";

const COMPACT_DESCRIPTION = "Free up context in this chat";
const COMPACT_BUSY_REASON = "Wait for the current answer to finish.";

const [PERFIL, PROFILE] = PROFILE_COMMANDS;
const [IMPORT, IMPORTAR] = IMPORT_COMMANDS;

interface CommandRow {
  command: SlashCommandId;
  english: string;
  other: string;
  description: string;
}

/** The owner's rows in their order: profile first. English word first, the other word second. */
const COMMANDS: readonly CommandRow[] = [
  { command: "profile", english: PROFILE, other: PERFIL, description: "Set up my profile" },
  { command: "import", english: IMPORT, other: IMPORTAR, description: "Import from another assistant" },
];

/** The group a row belongs to. */
export function slashGroup(match: Pick<SlashMatch, "command">): SlashGroup {
  return match.command === "skill" ? "skills" : "commands";
}

/** The typed word, lowercased, when the trimmed draft is one slash word (no space or line break); else null. */
function slashWord(draft: string): string | null {
  const typed = draft.trim().toLowerCase();
  return typed.startsWith("/") && !/\s/u.test(typed) ? typed : null;
}

/** Case- and accent-insensitive form: NFD, marks removed, lowercased. */
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** The Commands group for `typed` (07.26 rows, then `/compact`). */
function commandRows(typed: string, ctx: SlashContext): SlashMatch[] {
  if (ctx.aiChat) return [];
  const out: SlashMatch[] = [];
  if (ctx.personalOwner) {
    for (const c of COMMANDS) {
      // The English word names the row unless only the other word matches what is typed (`/pe` → `/perfil`).
      const english = c.english.startsWith(typed);
      if (!english && !c.other.startsWith(typed)) continue;
      const [name, alias] = english ? [c.english, c.other] : [c.other, c.english];
      out.push({ command: c.command, name, alias, description: c.description });
    }
  }
  if (ctx.botChat && COMPACT_COMMAND_WORD.startsWith(typed)) {
    out.push({
      command: "compact",
      name: COMPACT_COMMAND_WORD,
      alias: "",
      description: COMPACT_DESCRIPTION,
      ...(ctx.turnRunning ? { disabled: true, reason: COMPACT_BUSY_REASON } : {}),
    });
  }
  return out;
}

/**
 * The Skills group for `typed` (D-31, CD-9): name-prefix matches first, then title or description matches; inside each,
 * required first, then most recently used (never used last), then by name. "/" alone lists every skill.
 */
function skillRows(typed: string, ctx: SlashContext): SlashMatch[] {
  if (!ctx.skills || (ctx.aiChat && !ctx.skillsOn)) return [];
  const word = fold(typed.slice(1));
  const ranked: { tier: number; skill: SlashSkillOption }[] = [];
  for (const skill of ctx.skills) {
    if (fold(skill.name).startsWith(word)) ranked.push({ tier: 0, skill });
    else if (fold(skill.title).includes(word) || fold(skill.description).includes(word))
      ranked.push({ tier: 1, skill });
  }
  const used = (s: SlashSkillOption) =>
    s.lastUsedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(s.lastUsedAt);
  ranked.sort(
    (a, b) =>
      a.tier - b.tier ||
      Number(b.skill.required) - Number(a.skill.required) ||
      used(b.skill) - used(a.skill) ||
      (a.skill.name < b.skill.name ? -1 : a.skill.name > b.skill.name ? 1 : 0),
  );
  return ranked.map(({ skill }) => ({
    command: "skill",
    name: `/${skill.name}`,
    alias: "",
    description: skill.description,
    skill,
  }));
}

/**
 * The rows for `draft`: Commands, then Skills. The menu is open only when the trimmed draft starts with `/` and holds no
 * space or line break, and only while a row matches what is typed. With only `{ personalOwner }` this is the 07.26
 * menu: the owner of a personal agent gets `/profile` and `/import` (team bots, channels and AI chats get nothing,
 * D-11). An empty list means the menu is closed: the draft is an ordinary message.
 */
export function slashCommands(draft: string, ctx: SlashContext): SlashMatch[] {
  const typed = slashWord(draft);
  if (typed === null) return [];
  return [...commandRows(typed, ctx), ...skillRows(typed, ctx)];
}

/**
 * An AI chat with Skills off whose person has skills: while the draft is a slash word, the menu shows one hint row
 * ("Turn on Skills in Tools to use them here.") instead of the Skills group (UI-SPEC § 11.1).
 */
export function slashSkillsOffHint(draft: string, ctx: SlashContext): boolean {
  return ctx.aiChat === true && !ctx.skillsOn && (ctx.skills?.length ?? 0) > 0 && slashWord(draft) !== null;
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

export type SlashAction =
  | { kind: "send"; text: string }
  | { kind: "navigate"; command: "import" }
  | { kind: "insert"; text: string }
  | { kind: "compact" }
  | { kind: "none" };

/**
 * Running a row: the profile command is sent as the person's message with the word they typed (the API restarts the
 * interview, D-11); the import command opens the Import page and sends nothing (U-13); `/compact` asks for the
 * compaction at once and sends nothing (D-32), or does nothing while disabled; a skill inserts `/name ` in the draft and
 * sends nothing (U-21).
 */
export function slashAction(match: SlashMatch): SlashAction {
  if (match.disabled) return { kind: "none" };
  switch (match.command) {
    case "profile":
      return { kind: "send", text: match.name };
    case "import":
      return { kind: "navigate", command: "import" };
    case "compact":
      return { kind: "compact" };
    case "skill":
      return { kind: "insert", text: `${match.name} ` };
  }
}
