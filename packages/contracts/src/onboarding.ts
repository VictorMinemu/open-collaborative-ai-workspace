import { z } from "zod";
import { Id } from "./common";

/**
 * Phase 07.26 (D-01 … D-05, D-11, D-35, D-43, D-44): the onboarding interview of a personal agent. The state lives in
 * the API (`agent_onboarding`, one owner-only row per agent × owner); answers live in the chat and the confirmed
 * profile lives in memory, never here.
 *
 * Pure: no Node APIs (the web, the API and the OpenClaw plugin import it).
 */

// ---------------------------------------------------------------- state (D-02, D-60)

export const ONBOARDING_STATUSES = ["running", "done", "skipped"] as const;
export const OnboardingStatus = z.enum(ONBOARDING_STATUSES);
export type OnboardingStatus = z.infer<typeof OnboardingStatus>;

/** A BCP-47 language tag (subset) from the browser, a hint for the interview's language (D-02 "validated"). */
export const OnboardingLocale = z
  .string()
  .trim()
  .max(35)
  .regex(/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/, "a language tag such as es-ES");
export type OnboardingLocale = z.infer<typeof OnboardingLocale>;

/**
 * `GET /agents/:id/onboarding` (owner only, UI-SPEC R2). `status` null means there is no row yet: the one-time offer
 * shows above the composer of the agent's first chat while `offered` is true (D-60).
 */
export const OnboardingState = z.strictObject({
  status: OnboardingStatus.nullable(),
  conversationId: Id.nullable(),
  offered: z.boolean(),
});
export type OnboardingState = z.infer<typeof OnboardingState>;

/**
 * `POST /agents/:id/onboarding` (owner only):
 * - `start` starts the interview from the offer, or restarts it;
 * - `decline` declines the one-time offer of an agent created before the interview existed (Phase 35 D-18);
 * - `skip` is kept only so an older client gets the closed 409 `ONBOARDING_INTERVIEW_REQUIRED` rather than a 400: the
 *   owner cannot skip the first interview, the one before any confirmed `PROFILE.md` (Phase 35 D-16, D-20). A re-run
 *   after a confirmed profile can still be ended this way.
 */
export const OnboardingActionRequest = z.strictObject({
  action: z.enum(["start", "skip", "decline"]),
  locale: OnboardingLocale.optional(),
});
export type OnboardingActionRequest = z.infer<typeof OnboardingActionRequest>;

/** The `conflict(message, code)` code of the owner's refused skip of the first interview (Phase 35 D-16, D-20). */
export const ONBOARDING_INTERVIEW_REQUIRED = "interview_required" as const;

/** What started an interview (audit `onboarding.started { agentId, trigger }`, D-13). */
export const ONBOARDING_TRIGGERS = ["created", "offer", "command"] as const;
export const OnboardingTrigger = z.enum(ONBOARDING_TRIGGERS);
export type OnboardingTrigger = z.infer<typeof OnboardingTrigger>;

/** The interview's fixed numbers, in one place (D-03, D-05, D-44). */
export const ONBOARDING_LIMITS = {
  /**
   * Soft guidance for the skill, not a counter: at most fourteen questions, one at a time, every one skippable, aiming
   * at 8 to 12 minutes in all (Phase 33 D-04; was six in 07.26 D-05).
   */
  maxQuestions: 14,
  /**
   * The interview blocks stop after this many interview turns: the row becomes `skipped` with reason `turn_limit`
   * (Phase 33 D-04, room for the reading turns; was 40 in 07.26 D-03).
   */
  maxTurns: 60,
  /** A running interview without a turn for this many days becomes `skipped` (D-03). */
  idleDays: 14,
  /** The start job waits about this long for the agent's cell (D-44). */
  startDelaySeconds: 5,
  /** Start retries while the agent is still provisioning (D-44: about 10 tries over 5 minutes). */
  startRetries: 10,
  /** `ocw_profile_propose` cards a day per agent (D-06). */
  profileProposalsPerDay: 5,
  /**
   * After Save (Phase 33 WR-01): the owner's next turns in the interview's conversation still carry the skill, led by a
   * note that the interview is over, so its "After Save" steps reach the model. At most this many turns...
   */
  afterSaveTurns: 4,
  /** ...and only within this many hours of the save. */
  afterSaveHours: 24,
} as const;

// ---------------------------------------------------------------- commands (D-11, D-35)

/** Typed alone in a chat with one's own personal agent, (re)starts the interview there (D-11). */
export const PROFILE_COMMANDS = ["/perfil", "/profile"] as const;
/** The web composer's menu entries that open the Import page (D-35); never sent as a message. */
export const IMPORT_COMMANDS = ["/import", "/importar"] as const;

const PROFILE_COMMAND_SET: ReadonlySet<string> = new Set(PROFILE_COMMANDS);

/**
 * Whether `text` is the profile command, for the API and the web alike: the trimmed text (JavaScript `trim`: spaces,
 * tabs, line breaks) equals `/perfil` or `/profile` in any case. Never a prefix match: `/perfil now` and `/perfiles`
 * are ordinary messages.
 */
export function isProfileCommand(text: string): boolean {
  return PROFILE_COMMAND_SET.has(text.trim().toLowerCase());
}

// ---------------------------------------------------------------- anchor card (D-43)

/** The anchor card's title and the first words of its sentence (English; `ONBOARDING_ANCHOR_TITLES` has both). */
export const ONBOARDING_ANCHOR_TEXT = "Getting to know you";

/** The anchor card's title per language (Phase 35 D-21: the interview speaks the owner's language from its start). */
export const ONBOARDING_ANCHOR_TITLES = { en: ONBOARDING_ANCHOR_TEXT, es: "Conociéndote" } as const;

/**
 * The interview's language: `es` for Spanish and for Catalan, Galician and Basque (people in Spain, who read Spanish
 * better than English; the interview has no copy of its own in those languages), otherwise `en`. The person can still
 * ask for another language in the chat.
 */
export function onboardingLanguage(locale: string | null | undefined): keyof typeof ONBOARDING_ANCHOR_TITLES {
  return typeof locale === "string" && /^(?:es|ca|gl|eu)(?:$|[-_])/i.test(locale) ? "es" : "en";
}

/** Whether `text` is the anchor card's title in any language, or starts like its sentence (the stage finds it so). */
export function isOnboardingAnchorText(text: string): boolean {
  return Object.values(ONBOARDING_ANCHOR_TITLES).some((t) => text === t || text.startsWith(`${t} — `));
}

const ANCHOR_NAME_MAX = 40;
/** Markdown and HTML control characters: a name never carries markup into the card. */
const MARKUP_CHARS = /[*_`~#[\]<>|\\]/g;
/** Control and format characters (line breaks, zero-width, bidi overrides, BOM) plus the Unicode line separators. */
const INVISIBLE_CHARS = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

function anchorName(name: string, fallback: string): string {
  const clean = name.replace(INVISIBLE_CHARS, " ").replace(MARKUP_CHARS, "").replace(/\s+/g, " ").trim();
  let out = "";
  for (const ch of clean) {
    if (out.length + ch.length > ANCHOR_NAME_MAX) break;
    out += ch;
  }
  out = out.trimEnd();
  return out.length > 0 ? out : fallback;
}

/**
 * The platform-owned info card the interview's first turn anchors on (D-43), in the owner's language (D-21:
 * `onboardingLanguage`: Spanish, Catalan, Galician or Basque → Spanish, anything else English). The agent's name is placed as plain text: invisible characters
 * and line breaks become spaces, Markdown characters are removed, at most 40 characters; an empty name reads "your
 * agent" ("tu agente").
 */
export function onboardingAnchorText(agentName: string, locale?: string | null): string {
  if (onboardingLanguage(locale) === "es")
    return `${ONBOARDING_ANCHOR_TITLES.es} — ${anchorName(agentName, "tu agente")} te hará unas preguntas para prepararse. Puedes saltarte cualquiera de ellas.`;
  return `${ONBOARDING_ANCHOR_TEXT} — ${anchorName(agentName, "your agent")} will ask a few questions to set itself up. You can skip any of them.`;
}

// ---------------------------------------------------------------- realtime (D-02)

/** Durable `onboarding.updated` on the owner's `user:` stream: ids only (the client refetches the state). */
export const OnboardingUpdatedEvent = z.strictObject({ agentId: Id });
export type OnboardingUpdatedEvent = z.infer<typeof OnboardingUpdatedEvent>;
