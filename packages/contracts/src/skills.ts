import { z } from "zod";
import { Id } from "./common";

/**
 * Phase 07.26 (D-21, D-22): system skills, the first slice of the PRD's Skills service. The API ships them read-only
 * (`apps/api/src/modules/skills/system/<name>/`, Agent Skills format: `SKILL.md` plus optional sibling `.md` files);
 * a bot sees the listed ones in its `available_skills` block and reads them with `ocw_skill_read`.
 *
 * Pure: no Node APIs (the web, the API and the OpenClaw plugin import it).
 */

/** A skill's name: lowercase `a-z0-9-`, starting with a letter or digit, at most 64 characters. */
export const SkillName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "a skill name such as about-ocw");
export type SkillName = z.infer<typeof SkillName>;

/** A file inside one skill: a single `.md` segment (no separator, never a leading dot), at most 64 characters. */
export const SkillFileName = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,60}\.md$/, "a Markdown file name such as SKILL.md");
export type SkillFileName = z.infer<typeof SkillFileName>;

export const SKILL_LIMITS = {
  /** One `ocw_skill_read` answer's text, in UTF-8 bytes (D-22). */
  fileBytes: 32_768,
  /** `ocw_skill_read` calls per turn. */
  readsPerTurn: 10,
  /** Listed skills in a turn's `available_skills` block. */
  listedMax: 20,
} as const;

/** Files one skill may hold (the `files` list of a read answer). */
const SKILL_FILES_MAX = 20;

/**
 * The system skills this phase ships. `about-ocw` is listed (offered to every bot); `onboarding` is internal: injected
 * only in interview turns (D-03), never listed and never readable through `ocw_skill_read` (D-21).
 */
export const SYSTEM_SKILLS = { aboutOcw: "about-ocw", onboarding: "onboarding" } as const;

/** `POST /agent-channel/v1/skills/read` (`ocw_skill_read`): `file` defaults to `SKILL.md`. */
export const AgentChannelSkillRead = z.strictObject({
  eventId: Id,
  name: SkillName,
  file: SkillFileName.optional(),
});
export type AgentChannelSkillRead = z.infer<typeof AgentChannelSkillRead>;

export const SKILL_REFUSAL_CODES = ["skill_not_found", "skill_turn_limit"] as const;
export const SkillRefusalCode = z.enum(SKILL_REFUSAL_CODES);
export type SkillRefusalCode = z.infer<typeof SkillRefusalCode>;

/** The one fixed sentence per refusal the model reads: no placeholders, no ids, no paths. */
export const SKILL_SENTENCES: Readonly<Record<SkillRefusalCode, string>> = {
  skill_not_found: "There is no skill or file with that name. Use the names listed in available_skills.",
  skill_turn_limit: `You read ${SKILL_LIMITS.readsPerTurn} skill files in this turn. Use what you already read.`,
};

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

/**
 * The read answer: trusted, server-shipped text (no taint), the content hash as its version and the skill's file list.
 * A refusal carries its code and fixed sentence only.
 */
export const AgentChannelSkillReadResponse = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    name: SkillName,
    file: SkillFileName,
    version: z.string().regex(/^[0-9a-f]{64}$/),
    text: z.string().refine((s) => utf8Bytes(s) <= SKILL_LIMITS.fileBytes, {
      message: `skill file over ${SKILL_LIMITS.fileBytes} bytes`,
    }),
    files: z.array(SkillFileName).max(SKILL_FILES_MAX),
  }),
  z.strictObject({ ok: z.literal(false), code: SkillRefusalCode, sentence: z.string().max(300) }),
]);
export type AgentChannelSkillReadResponse = z.infer<typeof AgentChannelSkillReadResponse>;
