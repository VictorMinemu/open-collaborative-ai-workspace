/**
 * 07.27 (D-17, D-19, D-20, D-62; UI-SPEC § 1.3, § 1.4, § 2.2, § 2.5, § 5.4, § 8.3 and the Copywriting contract; S1, S4,
 * U-29, U-34): the skills word model. One set of words for every skills surface (the section, the skill page, rows, the
 * `/` menu, bot settings), so a scope, a state, a channel, a finding or a refusal reads the same everywhere.
 *
 * Pure and structural: no contract import (the code lists are copied from the phase outline § 3.4 and a parity test
 * proves them equal to `@ocw/contracts`). The web decides nothing here: the server decides installs, locks, winners and
 * refusals; these functions only name what it answered. The member-facing word is "Required", never "Mandatory".
 */

// ---------------------------------------------------------------- scopes (S1)

/** The scope keys the words are written for (the `/` menu's and conversation lists' `SkillOption.scope`). */
export const SKILL_OPTION_SCOPES_LOCAL = [
  "personal",
  "team",
  "company",
  "project",
  "builtin",
  "ocw",
] as const;
export type SkillScopeKey = (typeof SKILL_OPTION_SCOPES_LOCAL)[number];

/** The store's scopes (`SKILL_SCOPES`: `unit` and `org`) and the word key each one reads as. */
export const STORE_SCOPE_WORD_KEY = {
  personal: "personal",
  unit: "team",
  org: "company",
  project: "project",
} as const satisfies Record<string, SkillScopeKey>;
export type StoreSkillScope = keyof typeof STORE_SCOPE_WORD_KEY;

/** Any scope a view may carry: the store's or the menu's keys. */
export type AnySkillScope = SkillScopeKey | StoreSkillScope;

/** The word key of a scope, whichever list it comes from. */
export function scopeKey(scope: AnySkillScope): SkillScopeKey {
  return Object.hasOwn(STORE_SCOPE_WORD_KEY, scope)
    ? STORE_SCOPE_WORD_KEY[scope as StoreSkillScope]
    : (scope as SkillScopeKey);
}

const SCOPE_SHORT: Readonly<Record<SkillScopeKey, string>> = {
  personal: "Personal",
  team: "Team",
  company: "Company",
  project: "Project",
  builtin: "Built in",
  // 07.45 (D-20): a catalog skill, published by OCW.
  ocw: "Tandem",
};

/** The publisher a catalog skill names instead of a person (07.45 D-07). */
export const OCW_PUBLISHER = "Tandem";

/**
 * The scope's words: `chip` for the scope chip ("Team · Sales", "Project · Atlas"), `short` for tight places (the `/`
 * menu's row end, a phone row). A team or project without its name reads its short word.
 */
export function scopeWords(
  scope: AnySkillScope,
  names: { unitName?: string | null; projectName?: string | null } = {},
): { chip: string; short: string } {
  const key = scopeKey(scope);
  const short = SCOPE_SHORT[key];
  const name = key === "team" ? names.unitName : key === "project" ? names.projectName : null;
  return { chip: name ? `${short} · ${name}` : short, short };
}

/** "by you" for the viewer, "by {name}" otherwise (S1). */
export function ownerWords(owner: { name: string; isViewer: boolean }): string {
  return owner.isViewer ? "by you" : `by ${owner.name}`;
}

// ---------------------------------------------------------------- the viewer's state (§ 1.4, § 2.2)

export type SkillState = "none" | "installed" | "required" | "builtin" | "hidden" | "archived";

/**
 * The viewer's state of a skill, from the server's facts. Built-in skills are always on; a required skill shows the
 * lock even when the person also installed it or another skill wins its name (S4); a skill another one hides (D-20)
 * reads hidden; an archived skill the person still has installed keeps Installed (its Archived badge says it stops
 * loading, D-09).
 */
export function stateOf(view: {
  installed: boolean;
  required: boolean;
  builtin?: boolean;
  archived?: boolean;
  hiddenBy?: { id: string; title: string } | null;
}): SkillState {
  if (view.builtin) return "builtin";
  if (view.required) return "required";
  if (view.hiddenBy) return "hidden";
  if (view.installed) return "installed";
  if (view.archived) return "archived";
  return "none";
}

// ---------------------------------------------------------------- channels and versions (§ 2.2, § 2.5)

export type SkillChannelWord = "stable" | "candidate" | "pinned";

/** The channel as the toast names it: "stable", "new versions" or the pinned version. */
export function channelWords(channel: SkillChannelWord, version?: string | null): string {
  if (channel === "candidate") return "new versions";
  if (channel === "pinned" && version) return version;
  return "stable";
}

/** "Now on stable." / "Now on new versions." / "Now on 1.3.0." */
export function channelToast(channel: SkillChannelWord, version?: string | null): string {
  return `Now on ${channelWords(channel, version)}.`;
}

export type VersionBump = "patch" | "minor" | "major";

const SEMVER = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/u;

/** The next version for Save version's Patch / Minor / Major (§ 2.5). Throws on anything but `x.y.z`. */
export function bumpVersion(version: string, kind: VersionBump): string {
  const m = SEMVER.exec(version);
  if (!m) throw new Error(`Not a version: ${JSON.stringify(version)}`);
  const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (kind === "major") return `${major + 1}.0.0`;
  if (kind === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

// ---------------------------------------------------------------- Hidden by (D-20, § 1.4, § 5.4)

export type HiddenReason = "required_unit" | "required_company" | "more_recent" | "replaced_by_own";

/**
 * Why another skill wins the name: the row form ("required by Sales") or the skill page strip's ("it's required by
 * Sales"). `replaced_by_own` (07.45 D-17, a catalog skill losing to the person's or the company's own skill) has no row
 * words: the row reads "Hidden by «title»" alone.
 */
export function hiddenReasonWords(
  reason: HiddenReason,
  form: "row" | "strip",
  unitName?: string | null,
): string {
  const unit = unitName || "a team";
  switch (reason) {
    case "required_unit":
      return form === "row" ? `required by ${unit}` : `it's required by ${unit}`;
    case "required_company":
      return form === "row" ? "required by the company" : "it's required by the company";
    case "more_recent":
      return form === "row" ? "installed more recently" : "you installed it more recently";
    case "replaced_by_own":
      return form === "row" ? "" : "it's your own or your company's skill";
  }
}

// ---------------------------------------------------------------- lists (§ 1.3)

export type SkillTabKey = "mine" | "shared" | "team" | "company" | "explore";

/** What ordering needs of a row (structural: a list row view fits it). */
export interface SortableSkillRow {
  title: string;
  name: string;
  required: boolean;
  builtin?: boolean;
  /** My skills: one of the person's own personal skills (Yours); else In use. */
  own?: boolean;
  updatedAt?: string | null;
  lastUsedAt?: string | null;
  sharedAt?: string | null;
}

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : Number.NEGATIVE_INFINITY);
const newest = (a: string | null | undefined, b: string | null | undefined) => {
  const d = time(b) - time(a);
  return Number.isNaN(d) ? 0 : d;
};
const alphabetical = (a: SortableSkillRow, b: SortableSkillRow) =>
  a.title.localeCompare(b.title, "en", { sensitivity: "base" }) ||
  (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
const requiredFirst = (a: SortableSkillRow, b: SortableSkillRow) => Number(b.required) - Number(a.required);
const builtinLast = (a: SortableSkillRow, b: SortableSkillRow) => Number(!!a.builtin) - Number(!!b.builtin);

/**
 * A tab's rows in the UI-SPEC § 1.3 order (a new array). My skills: Yours (last updated first), then In use (required,
 * then by recency of use, built-in last). Shared with me: newest share first. Team and Company: required first, then
 * alphabetical. Explore: alphabetical, built-in last.
 */
export function sortRows<T extends SortableSkillRow>(rows: readonly T[], tab: SkillTabKey): T[] {
  const out = [...rows];
  switch (tab) {
    case "mine":
      return out.sort(
        (a, b) =>
          Number(!!b.own) - Number(!!a.own) ||
          (a.own && b.own
            ? newest(a.updatedAt, b.updatedAt)
            : requiredFirst(a, b) || builtinLast(a, b) || newest(a.lastUsedAt, b.lastUsedAt)) ||
          alphabetical(a, b),
      );
    case "shared":
      return out.sort((a, b) => newest(a.sharedAt, b.sharedAt) || alphabetical(a, b));
    case "team":
    case "company":
      return out.sort((a, b) => requiredFirst(a, b) || alphabetical(a, b));
    case "explore":
      return out.sort((a, b) => builtinLast(a, b) || alphabetical(a, b));
  }
}

/** Case- and accent-insensitive form: NFD, marks removed, lowercased. */
const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Search: the query (trimmed) in the name, title or description, ignoring case and accents. Empty matches all. */
export function matchesSkill(
  row: { name: string; title: string; description?: string | null },
  query: string,
): boolean {
  const q = fold(query.trim());
  if (q === "") return true;
  return [row.name, row.title, row.description ?? ""].some((field) => fold(field).includes(q));
}

// ---------------------------------------------------------------- relative links in SKILL.md (D-16, R19, U-27)

/** One segment of a skill file path (the store's SkillPath rule, D-49). */
const SKILL_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
/** A file at most 4 folders deep. */
const SKILL_PATH_SEGMENTS_MAX = 5;

/**
 * The path inside the skill a SKILL.md link names (`references/x.md`, `./references/x.md#usage`), or null for anything
 * else: a scheme, a root-relative or protocol-relative link, a backslash, an empty, `.` or `..` segment, a leading-dot
 * segment, more than 4 folders or a segment outside the SkillPath rule (T-0727-09-T). The query and fragment are cut
 * first, then the rest is decoded once. Only a path this returns may become an in-app link (`resolveRelative`); every
 * other link keeps the Markdown renderer's rules, and the server stays the authority on every file read.
 */
export function skillRelativePath(href: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/iu.test(href) || /^[/\\]/u.test(href) || href.includes("\\")) return null;
  const cut = href.split(/[?#]/u, 1)[0] ?? "";
  let path: string;
  try {
    path = decodeURIComponent(cut);
  } catch {
    return null;
  }
  if (path.startsWith("./")) path = path.slice(2);
  if (path === "" || path.includes("\\")) return null;
  const segments = path.split("/");
  if (segments.length > SKILL_PATH_SEGMENTS_MAX || !segments.every((s) => SKILL_SEGMENT.test(s))) return null;
  return segments.join("/");
}

// ---------------------------------------------------------------- findings (§ 3.4, Copywriting "Findings")

/** The scanner's codes (outline § 3.4: the nine that block, then the eleven warnings). */
export const SKILL_FINDING_CODES_LOCAL = [
  "secret",
  "executable",
  "symlink",
  "special_file",
  "path_escape",
  "allowed_tools_unknown",
  "skill_shell_injection",
  "skill_hooks_declared",
  "ascii_smuggling",
  "invisible_unicode",
  "html_comment",
  "instruction_override",
  "download_execute",
  "network_call",
  "write_outside",
  "destructive",
  "long_line",
  "skill_md_large",
  "encoded_blob",
  "allowed_tools_runtime_only",
] as const;
export type SkillFindingCode = (typeof SKILL_FINDING_CODES_LOCAL)[number];

/**
 * A finding's sentence, said of the file it is in ("{path} is a program. …"). UI-SPEC's closed sentences where they
 * exist; `special_file`, `skill_shell_injection`, `skill_hooks_declared`, `encoded_blob` and
 * `allowed_tools_runtime_only` are this plan's words. `{tool}` is the only value ever shown; a secret never is.
 */
export const FINDING_SENTENCES: Readonly<Record<SkillFindingCode, string>> = {
  secret: "holds a secret (never shown).",
  executable: "is a program. Programs can't be part of a skill.",
  symlink: "is a link. Links can't be part of a skill.",
  special_file: "is a special file. Only regular files can be part of a skill.",
  path_escape: "points outside the skill.",
  allowed_tools_unknown: "allowed-tools names a tool Tandem doesn't offer: {tool}.",
  skill_shell_injection: "runs a shell command when it loads. Skills can't do that.",
  skill_hooks_declared: "declares hooks. Skills can't run hooks.",
  ascii_smuggling: "has hidden or direction-changing characters.",
  invisible_unicode: "has hidden or direction-changing characters.",
  html_comment: "an HTML comment hides text.",
  instruction_override: "asks the agent to ignore its instructions.",
  download_execute: "downloads and runs code.",
  network_call: "makes network calls.",
  write_outside: "writes outside the skill or the workspace.",
  destructive: "deletes everything (rm -rf /).",
  long_line: "has a very long line.",
  skill_md_large: "SKILL.md is over 40 KB.",
  encoded_blob: "holds a long encoded block.",
  allowed_tools_runtime_only: "allowed-tools names {tool}, which only Work Zone sessions use.",
};

/** The finding sentences when the tool name is not known (no placeholder is ever shown). */
const FINDING_FALLBACKS: Partial<Record<SkillFindingCode, string>> = {
  allowed_tools_unknown: "allowed-tools names a tool Tandem doesn't offer.",
  allowed_tools_runtime_only: "allowed-tools names a tool only Work Zone sessions use.",
};

/** Any code the web has no words for. */
export const GENERIC_REFUSAL = "Couldn't do that. Try again.";

/** The UI-SPEC offline sentence (not a server code: the request never left). */
export const OFFLINE_SENTENCE = "You're offline. Try again when you're back online.";

/** `{key}` placeholders filled from `vars`; null when one has no value. */
function fill(
  template: string,
  vars: Readonly<Record<string, string | number | null | undefined>>,
): string | null {
  let missing = false;
  const out = template.replace(/\{([a-z]+)\}/gu, (_, key: string) => {
    const value = Object.hasOwn(vars, key) ? vars[key] : undefined;
    if (value === null || value === undefined || value === "") {
      missing = true;
      return "";
    }
    return String(value);
  });
  return missing ? null : out;
}

/** A finding's sentence. Only the code and a tool name go in: a secret's value never reaches this function. */
export function findingSentence(code: string, opts: { tool?: string | null } = {}): string {
  if (!Object.hasOwn(FINDING_SENTENCES, code)) return GENERIC_REFUSAL;
  const finding = code as SkillFindingCode;
  if (finding === "secret") return FINDING_SENTENCES.secret;
  return (
    fill(FINDING_SENTENCES[finding], { tool: opts.tool }) ?? FINDING_FALLBACKS[finding] ?? GENERIC_REFUSAL
  );
}

// ---------------------------------------------------------------- refusals (§ 3.4, § 8.3)

/** Import refusals (outline § 3.4, `SKILL_IMPORT_REFUSAL_CODES`). */
export const SKILL_IMPORT_REFUSAL_CODES_LOCAL = [
  "no_skills",
  "too_large",
  "zip_bomb",
  "encrypted",
  "unsafe_archive",
  "too_many_skills",
  "host_not_allowed",
  "repo_unavailable",
  "forge_unsupported",
  "daily_limit",
  "one_at_a_time",
  "timeout",
  "failed",
  "stale_preview",
  "name_conflict",
  "skill_blocked_in_import",
] as const;
export type SkillImportRefusalCode = (typeof SKILL_IMPORT_REFUSAL_CODES_LOCAL)[number];

/**
 * UI-SPEC § 8.3's binding words; `forge_unsupported`, `stale_preview`, `name_conflict` and `skill_blocked_in_import`
 * are this plan's (the result row's "Rename yours first." for the conflict).
 */
export const IMPORT_REFUSAL_SENTENCES: Readonly<Record<SkillImportRefusalCode, string>> = {
  no_skills:
    "We couldn't find a SKILL.md. Skills need a SKILL.md at the root, in <name>/ or in skills/<name>/.",
  too_large: "This file is {size}. Imports can be up to 20 MB.",
  zip_bomb: "This ZIP unpacks to more data than we can read safely.",
  encrypted: "This ZIP is protected with a password. Upload it without a password.",
  unsafe_archive:
    "This ZIP has files we can't read safely (links, paths outside the folder or a broken directory).",
  too_many_skills: "This has more than 50 skills. Import a smaller folder.",
  host_not_allowed: "{host} isn't an allowed Git site. Allowed: {hosts}.",
  repo_unavailable: "We couldn't download this repository. Check the address and that it's public.",
  forge_unsupported: "We can't read repositories from {host} yet.",
  daily_limit: "You've imported 5 times today. Try again tomorrow.",
  one_at_a_time: "Another import is still being read. Wait for it to finish, then try again.",
  timeout: "Reading this took too long. Try a smaller folder.",
  failed: "Couldn't read this import. Try again.",
  stale_preview: "This preview is out of date. Read it again.",
  name_conflict: "You already have “{name}”. Rename yours first.",
  skill_blocked_in_import: "Some skills can't be imported. Leave them out and try again.",
};

/** Store, cell and compaction refusals (outline § 3.4, `SKILL_HTTP_REFUSAL_CODES`). */
export const SKILL_STORE_REFUSAL_CODES_LOCAL = [
  "skill_not_found",
  "skill_invalid",
  "skill_blocked",
  "skill_name_taken",
  "skill_name_reserved",
  "skill_cap_reached",
  "skill_install_cap",
  "skill_mandatory",
  "skill_mandatory_cap",
  "skill_share_cap",
  "skill_outside_content",
  "skill_not_maintainer",
  "skill_base_moved",
  "skill_version_cap",
  "skill_shared_with_others",
  "skill_archived",
  "skill_review_pending",
  "skill_review_stale",
  "skill_review_decided",
  "skill_review_expired",
  "skill_scripts_unread",
  "skill_reason_required",
  "skill_bot_scope",
  "skill_audience_too_wide",
  "skill_turn_limit",
  "skill_draft_turn_limit",
  "skill_draft_daily_limit",
  "skill_draft_stale",
  "skill_draft_expired",
  "sandbox_unavailable",
  "compact_busy",
  "compact_not_allowed",
  "skill_catalog_read_only",
  "skill_pack_not_found",
] as const;
export type SkillStoreRefusalCode = (typeof SKILL_STORE_REFUSAL_CODES_LOCAL)[number];

/**
 * The UI-SPEC words where the spec has them (caps, names, the lock, review, bots, compaction); the rest are this
 * plan's. `skill_mandatory` reads Required (U-34).
 */
export const STORE_REFUSAL_SENTENCES: Readonly<Record<SkillStoreRefusalCode, string>> = {
  skill_not_found: "This skill isn't available.",
  skill_invalid: "Something in this skill isn't valid. Check it and try again.",
  skill_blocked: "This version can't be saved. Fix what's listed and try again.",
  skill_name_taken: "You already have a skill named “{name}”.",
  skill_name_reserved: "“{name}” is reserved for a built-in skill.",
  skill_cap_reached: "You have 100 skills. Delete or archive one to create another.",
  skill_install_cap: "You've installed 50 skills. Uninstall one to install another.",
  skill_mandatory: "Required by {unit} for you. It can't be removed.",
  skill_mandatory_cap:
    "Some people in {unit} already have 15 required skills. Stop requiring another skill first.",
  skill_share_cap: "You can share a skill with up to 50 people and teams.",
  skill_outside_content: "Outside content: mark it reviewed first.",
  skill_not_maintainer: "Only the people who maintain this skill can do that.",
  skill_base_moved: "Someone saved a new version while you were editing. Review the conflicts.",
  skill_version_cap: "This skill has 200 versions. Archive it and start a new one.",
  skill_shared_with_others: "Others use this skill. Archive it instead.",
  skill_archived: "Archived. It doesn't load anywhere.",
  skill_review_pending: "This skill is already in review.",
  skill_review_stale: "This version changed after it was sent for review.",
  skill_review_decided: "Already decided.",
  skill_review_expired: "This review expired.",
  skill_scripts_unread: "Read the scripts, then tick the box.",
  skill_reason_required: "Give a reason. The author gets it.",
  skill_bot_scope: "Personal skills can't be installed on a team bot.",
  skill_audience_too_wide: "Not everyone who uses this bot can read this skill.",
  skill_turn_limit: "This answer has read as many skills as it can.",
  skill_draft_turn_limit: "One skill draft per answer.",
  skill_draft_daily_limit: "This agent has drafted 10 skills today. Try again tomorrow.",
  skill_draft_stale: "The skill changed since this was drafted. Edit to choose what to keep.",
  skill_draft_expired: "Not saved in time. Ask {agent} to draft it again.",
  sandbox_unavailable: "The agent's workspace isn't available right now. Try again.",
  compact_busy: "Wait for the current answer to finish.",
  compact_not_allowed: "Only people who can message {agent} here can do this.",
  skill_catalog_read_only:
    "Built-in Tandem skills can't be changed. You can still install, pin or archive them.",
  skill_pack_not_found: "This pack is not available.",
};

/** The sentences when a value is not known (no placeholder is ever shown). */
const REFUSAL_FALLBACKS: Readonly<Record<string, string>> = {
  too_large: "This file is too large. Imports can be up to 20 MB.",
  host_not_allowed: "This isn't an allowed Git site.",
  forge_unsupported: "We can't read repositories from this site yet.",
  name_conflict: "You already have a skill with this name. Rename yours first.",
  skill_name_taken: "You already have a skill with this name.",
  skill_name_reserved: "This name is reserved for a built-in skill.",
  skill_mandatory: "This skill is required for you. It can't be removed.",
  skill_mandatory_cap: "Some people already have 15 required skills. Stop requiring another skill first.",
  skill_draft_expired: "Not saved in time. Ask your agent to draft it again.",
  compact_not_allowed: "Only people who can message this agent here can do this.",
};

/**
 * A refusal code's words (import or store), filled with `vars` ({name}, {unit}, {host}, {hosts}, {size}, {agent}).
 * Values are untrusted text and render as text nodes. An unknown code reads "Couldn't do that. Try again."
 */
export function refusalText(
  code: string,
  vars: Readonly<Record<string, string | number | null | undefined>> = {},
): string {
  const template = Object.hasOwn(IMPORT_REFUSAL_SENTENCES, code)
    ? IMPORT_REFUSAL_SENTENCES[code as SkillImportRefusalCode]
    : Object.hasOwn(STORE_REFUSAL_SENTENCES, code)
      ? STORE_REFUSAL_SENTENCES[code as SkillStoreRefusalCode]
      : null;
  if (template === null) return GENERIC_REFUSAL;
  return fill(template, vars) ?? REFUSAL_FALLBACKS[code] ?? GENERIC_REFUSAL;
}
