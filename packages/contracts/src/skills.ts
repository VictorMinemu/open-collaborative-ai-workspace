import { z } from "zod";
import { Id } from "./common";

/**
 * Phase 07.26 (D-21, D-22): system skills, the first slice of the PRD's Skills service. The API ships them read-only
 * (`apps/api/src/modules/skills/system/<name>/`, Agent Skills format: `SKILL.md` plus optional sibling `.md` files);
 * a bot sees the listed ones in its `available_skills` block and reads them with `ocw_skill_read`.
 *
 * Phase 07.27 (D-01 … D-63) adds the skills store: personal, team (unit), company (org) and project skills kept as
 * immutable versions of up to 100 files. This file holds their names, paths and limits and the two cell DTOs
 * (`ocw_skill_read`, widened, and `ocw_skill_draft`). The frontmatter parser, the version hash and the scanner live in
 * `skill-format.ts` / `skill-scan.ts`, the HTTP DTOs in `skill-store.ts`; those import from here, never the reverse
 * (no module cycle).
 *
 * Pure: no Node APIs (the web, the API and the OpenClaw plugin import it).
 */

/** A skill's name: lowercase `a-z0-9-`, starting with a letter or digit, at most 64 characters. */
export const SkillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a skill name such as about-ocw");
export type SkillName = z.infer<typeof SkillName>;

/**
 * 07.27 (D-43): a store skill's name. `SkillName` plus the agentskills.io rules the 07.26 regex lets through: no
 * trailing dash and no double dash, so an exported `skills/<name>/` folder passes `skills-ref validate`. System skills
 * keep `SkillName` (both of theirs pass this one too).
 */
export const StoreSkillName = SkillName.refine((name) => !name.endsWith("-") && !name.includes("--"), {
  message: "a skill name without a trailing dash or a double dash",
});
export type StoreSkillName = z.infer<typeof StoreSkillName>;

/** A file inside one skill: a single `.md` segment (no separator, never a leading dot), at most 64 characters. */
export const SkillFileName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.md$/, "a Markdown file name such as SKILL.md");
export type SkillFileName = z.infer<typeof SkillFileName>;

/** 07.27 (D-02, D-08, D-11, D-22, D-28, D-29, D-49, D-59): every number of the skills store, in one place. */
export const STORE_SKILL_LIMITS = {
  /** Files in one version. */
  files: 100,
  /** Folders above a file (`a/b/c/d/file`). */
  depth: 4,
  /** One text file (UTF-8 bytes; kept in PostgreSQL). */
  textBytes: 262_144,
  /** One binary asset (bytes; kept in Garage under an id-only key). */
  binaryBytes: 1_048_576,
  /** Every file of one version together. */
  versionBytes: 5_242_880,
  /** Skills listed in one turn (the rest are "N more installed"). */
  listed: 30,
  /** One `ocw_skill_read` answer's text (UTF-8 bytes); longer files page with `offset` / `nextOffset`. */
  readBytes: 65_536,
  /** Extra files one `ocw_skill_draft` may carry (besides the body). */
  draftFiles: 20,
  /** One drafted file, and the drafted body (UTF-8 bytes). */
  draftFileBytes: 65_536,
  /** Drafts per asker per day. */
  draftsPerDay: 10,
  /** Drafts per turn. */
  draftsPerTurn: 1,
  /** Personal skills one person owns. */
  personalSkills: 100,
  /** Installs per subject (a person or a bot). */
  installs: 50,
  /** Required (mandatory) skills effective for one person. */
  mandatoryEffective: 15,
  /** People and teams one skill is shared with (a team counts once). */
  shareGrantees: 50,
  /** Versions kept per skill. */
  versions: 200,
  /** One import (a ZIP upload or a forge archive). */
  importBytes: 20_971_520,
  /** Skills found in one import. */
  importSkills: 50,
  /** Imports a person starts per day. */
  importsPerDay: 5,
  /** `description` in the frontmatter (characters). */
  descriptionMax: 1024,
  /** A description as listings show it (characters). */
  listingDescription: 300,
  /** `compatibility` in the frontmatter (characters). */
  compatibilityMax: 500,
  /** A changelog line, from the second version on (characters). */
  changelogMin: 3,
  changelogMax: 200,
  /** A skill's display title (characters). */
  titleMax: 120,
  /** Days a pending review waits before it expires. */
  reviewDays: 14,
  /** Days an unanswered draft card waits before it expires. */
  draftDays: 14,
  /** `SKILL.md` above this warns `skill_md_large` (UTF-8 bytes). */
  skillMdWarnBytes: 40_960,
  /** A line above this warns `long_line` (characters). */
  longLine: 2000,
  /** A base64-looking run of at least this many characters warns `encoded_blob`. */
  encodedBlobBytes: 1024,
} as const;

/** One path segment (D-49): starts with a letter or digit, then letters, digits, dot, dash or underscore, ≤ 100. */
const SKILL_PATH_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

/** True when `path` is a store path (also used by the scanner's `path_escape` rule). */
export function isSkillPath(path: string): boolean {
  if (path.length < 1 || path.length > 255) return false;
  const segments = path.split("/");
  if (segments.length > STORE_SKILL_LIMITS.depth + 1) return false;
  return segments.every((segment) => SKILL_PATH_SEGMENT.test(segment));
}

/**
 * 07.27 (D-02, D-49): a file inside a store skill. Relative and `/`-separated: at most 4 folders and one file name,
 * every segment 1-100 characters starting with a letter or digit. So never `..`, never absolute, never a dot-leading
 * segment (`.git`), never empty, never a backslash, a drive letter or a control character. Every `SkillFileName` is a
 * `SkillPath`. The refusal message never echoes the value.
 */
export const SkillPath = z
  .string()
  .refine(isSkillPath, { message: "a relative path such as references/notes.md (at most 4 folders, no ..)" });
export type SkillPath = z.infer<typeof SkillPath>;

export const SKILL_LIMITS = {
  /** One system skill file a bot reads (07.26 D-22; the API's loader cap). Store reads page at `readBytes`. */
  fileBytes: 32_768,
  /** `ocw_skill_read` calls per turn. */
  readsPerTurn: 10,
  /** Listed skills in a turn's `available_skills` block. 07.27 D-22: 30 listed, the rest behind "N more installed". */
  listedMax: 30,
} as const;

/** 07.27 (D-03): a store skill's scope. `unit` = a team of the org chart; `org` = the company. */
export const SKILL_SCOPES = ["personal", "unit", "org", "project"] as const;
export const SkillScope = z.enum(SKILL_SCOPES);
export type SkillScope = z.infer<typeof SkillScope>;

/** 07.27 (D-04): what an install follows. */
export const SKILL_CHANNELS = ["stable", "candidate"] as const;
export const SkillChannel = z.enum(SKILL_CHANNELS);
export type SkillChannel = z.infer<typeof SkillChannel>;

/**
 * The system skills OCW ships. `about-ocw` and `ocw-memory` (how to use memory, ADR-0126: the channel's memory guidance
 * sends every turn that may change memory to it) are listed (offered to every bot); `onboarding` is internal: injected
 * only in interview turns (D-03), never listed and never readable through `ocw_skill_read` (D-21).
 */
export const SYSTEM_SKILLS = {
  aboutOcw: "about-ocw",
  ocwMemory: "ocw-memory",
  onboarding: "onboarding",
} as const;

/**
 * `POST /agent-channel/v1/skills/read` (`ocw_skill_read`): `file` defaults to `SKILL.md`. 07.27 (D-22, D-49): `file`
 * is any `SkillPath`, `offset` pages a long file (UTF-8 bytes) and `toSandbox` copies the file (or, without `file`, the
 * whole skill) into the bot's sandbox. Every new key is optional, so the 07.26 body still parses.
 */
export const AgentChannelSkillRead = z.strictObject({
  eventId: Id,
  name: SkillName,
  file: SkillPath.optional(),
  offset: z.number().int().min(0).max(STORE_SKILL_LIMITS.textBytes).optional(),
  toSandbox: z.boolean().optional(),
});
export type AgentChannelSkillRead = z.infer<typeof AgentChannelSkillRead>;

/**
 * The agent-route refusals (07.26 two, 07.27 seven more), in this order. 07.27-03 mirrors this list and
 * `SKILL_SENTENCES` verbatim in the plugin protocol. A blocked draft (a secret, a name already taken, the personal cap)
 * is not a refusal: the draft is staged and its card shows the blocked state (`{ ok: true, state: "blocked" }`).
 */
export const SKILL_REFUSAL_CODES = [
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
] as const;
export const SkillRefusalCode = z.enum(SKILL_REFUSAL_CODES);
export type SkillRefusalCode = z.infer<typeof SkillRefusalCode>;

/** The one fixed sentence per refusal the model reads: no placeholders, no ids, no paths. */
export const SKILL_SENTENCES: Readonly<Record<SkillRefusalCode, string>> = {
  skill_not_found: "There is no skill or file with that name. Use the names listed in available_skills.",
  skill_turn_limit: `You read ${SKILL_LIMITS.readsPerTurn} skill files in this turn. Use what you already read.`,
  skill_audience_too_wide: "Someone in this conversation can't read that skill, so it can't be used here.",
  skill_invalid:
    "That skill draft is not valid. Keep the name, description and files within the limits and try again.",
  skill_name_reserved: "That name belongs to a built-in skill. Choose another name.",
  skill_not_maintainer:
    "You can only update a skill the person you work for maintains. Draft a new skill instead.",
  skill_draft_turn_limit: "You already drafted a skill in this turn. Wait for the person's answer.",
  skill_draft_daily_limit: `You drafted ${STORE_SKILL_LIMITS.draftsPerDay} skills today for this person. Try again tomorrow.`,
  sandbox_unavailable:
    "There is no sandbox for this conversation, so the skill can't be copied there. Read its files instead.",
  skill_draft_unavailable:
    "Drafting a skill isn't possible in this turn. Nothing was drafted. Ask the person to request it again in a new message.",
  skill_catalog_read_only:
    "That is a built-in OCW skill, so it can't be changed. Draft a new skill with another name instead.",
};

/** UTF-8 byte length (no Node `Buffer`). */
export const skillTextBytes = (s: string): number => new TextEncoder().encode(s).length;

/** 07.27 (D-22): the sandbox folder a skill is copied to (`toSandbox`), always `/workspace/.skills/<name>/`. */
const SANDBOX_SKILL_DIR = /^\/workspace\/\.skills\/[a-z0-9][a-z0-9-]{0,63}\/$/;

/**
 * The read answer: the text (at most `STORE_SKILL_LIMITS.readBytes`), the version's content hash and the skill's file
 * list. 07.27 (D-22, D-48): `nextOffset` when more of the file is left, `untrusted` when the read taints the turn (the
 * skill was not written by the asker, or came from outside content), `copied` when `toSandbox` copied it. A refusal
 * carries its code and fixed sentence only.
 */
export const AgentChannelSkillReadResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    name: SkillName,
    file: SkillPath,
    version: z.string().regex(/^[0-9a-f]{64}$/),
    text: z.string().refine((s) => skillTextBytes(s) <= STORE_SKILL_LIMITS.readBytes, {
      message: `skill file text over ${STORE_SKILL_LIMITS.readBytes} bytes`,
    }),
    files: z.array(SkillPath).max(STORE_SKILL_LIMITS.files),
    nextOffset: z.number().int().min(1).optional(),
    untrusted: z.boolean().optional(),
    copied: z
      .strictObject({
        dir: z.string().regex(SANDBOX_SKILL_DIR),
        files: z.number().int().min(1).max(STORE_SKILL_LIMITS.files),
        bytes: z.number().int().min(0),
      })
      .optional(),
  }),
  z.strictObject({ ok: z.literal(false), code: SkillRefusalCode, sentence: z.string().max(300) }),
]);
export type AgentChannelSkillReadResponse = z.infer<typeof AgentChannelSkillReadResponse>;

const withinDraftBytes = (s: string) => skillTextBytes(s) <= STORE_SKILL_LIMITS.draftFileBytes;
const DRAFT_BYTES_MESSAGE = `over ${STORE_SKILL_LIMITS.draftFileBytes} bytes`;

/** 07.27 (D-11): one extra text file of a draft. `SKILL.md` is the body, never an extra file. */
export const AgentChannelSkillDraftFile = z.strictObject({
  path: SkillPath.refine((path) => path.toLowerCase() !== "skill.md", {
    message: "SKILL.md is the draft's body, not an extra file",
  }),
  text: z.string().refine(withinDraftBytes, { message: DRAFT_BYTES_MESSAGE }),
});
export type AgentChannelSkillDraftFile = z.infer<typeof AgentChannelSkillDraftFile>;

/**
 * 07.27 (D-11, D-14): `POST /agent-channel/v1/skills/draft` (`ocw_skill_draft`). A new personal skill for the asker,
 * or (`skillId`) a new version of one the asker maintains. `body` is the `SKILL.md` body without frontmatter (the API
 * writes the frontmatter from `name` and `description`); `files` are at most 20 extra text files (no binaries from a
 * model), each at most 64 KiB, with unique paths (also ignoring case).
 */
export const AgentChannelSkillDraft = z.strictObject({
  eventId: Id,
  skillId: Id.optional(),
  name: StoreSkillName,
  title: z.string().min(1).max(STORE_SKILL_LIMITS.titleMax).optional(),
  description: z.string().min(1).max(STORE_SKILL_LIMITS.descriptionMax),
  body: z.string().refine(withinDraftBytes, { message: DRAFT_BYTES_MESSAGE }),
  files: z
    .array(AgentChannelSkillDraftFile)
    .max(STORE_SKILL_LIMITS.draftFiles)
    .refine((files) => new Set(files.map((f) => f.path.toLowerCase())).size === files.length, {
      message: "each extra file path once",
    })
    .optional(),
  changelog: z.string().min(STORE_SKILL_LIMITS.changelogMin).max(STORE_SKILL_LIMITS.changelogMax).optional(),
});
export type AgentChannelSkillDraft = z.infer<typeof AgentChannelSkillDraft>;

/**
 * The draft answer: the staged draft and the card message that shows it. `blocked` = staged but not savable as is (a
 * secret, a name the asker already uses, the personal cap): the card says why. A refusal carries its code and fixed
 * sentence only.
 */
export const AgentChannelSkillDraftResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    draftId: Id,
    messageId: Id,
    state: z.enum(["pending", "blocked"]),
  }),
  z.strictObject({ ok: z.literal(false), code: SkillRefusalCode, sentence: z.string().max(300) }),
]);
export type AgentChannelSkillDraftResponse = z.infer<typeof AgentChannelSkillDraftResponse>;
