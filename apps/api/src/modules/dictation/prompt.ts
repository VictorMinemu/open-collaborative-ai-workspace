import { devices, orgUnits, projects, type Tx } from "@ocw/db";
import { and, asc, eq, isNull } from "drizzle-orm";
import type { Core } from "../../core";

/**
 * 07.13.1.1.5 (D-03): the short `prompt` that biases the engine's spelling: one punctuated sentence in Spanish or
 * English (so accents, ñ and punctuation come out right) and a glossary of names the member is likely to say (the
 * organization's, its project units', the member's own Work Zone projects'). Never content from chats. Names are
 * sanitized (no control characters or line breaks), each at most 60 characters, at most 40 of them, and the whole
 * prompt at most 600 characters; the output is only ever inserted as plain text into the asker's own composer.
 */

const SENTENCE: Record<string, { text: string; label: string }> = {
  es: {
    text: "Hola, ¿qué tal? Esto es un dictado en español, con tildes, eñes y signos de puntuación.",
    label: "Nombres",
  },
  en: { text: "Hello, how are you? This is a dictation in English, with punctuation.", label: "Names" },
};
const MAX_TERM_CHARS = 60;
const MAX_TERMS = 40;
const MAX_PROMPT_CHARS = 600;

function sanitizeTerms(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of terms) {
    const term = raw
      .replace(/\p{Cc}/gu, " ")
      .replace(/\s+/gu, " ")
      .trim()
      .slice(0, MAX_TERM_CHARS)
      .trim();
    const key = term.toLocaleLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length === MAX_TERMS) break;
  }
  return out;
}

/** `language` is the code sent to the engine (null or `auto` = detect automatically). */
export function buildDictationPrompt(input: {
  language: string | null;
  terms: readonly string[];
}): string | null {
  const sentence = input.language ? SENTENCE[input.language] : undefined;
  const terms = sanitizeTerms(input.terms);
  const compose = (names: string[]) => {
    if (names.length === 0) return sentence?.text ?? null;
    const list = `${names.join(", ")}.`;
    return sentence ? `${sentence.text} ${sentence.label}: ${list}` : list;
  };
  // Names are dropped from the end, whole, until the prompt fits.
  let prompt = compose(terms);
  while (prompt !== null && prompt.length > MAX_PROMPT_CHARS && terms.length > 0) {
    terms.pop();
    prompt = compose(terms);
  }
  return prompt;
}

/**
 * The names, in order: the organization's, its project units', then the member's own live Work Zone projects' (on
 * devices they own). Read in the member's own tenant transaction; `buildDictationPrompt` sanitizes and caps them.
 */
export async function dictationTerms(
  tx: Tx,
  core: Core,
  who: { organizationId: string; userId: string },
): Promise<string[]> {
  const terms: string[] = [];
  const orgName = await core.identity.organizationName(who.organizationId);
  if (orgName) terms.push(orgName);
  const units = await tx
    .select({ name: orgUnits.name })
    .from(orgUnits)
    .where(eq(orgUnits.kind, "project"))
    .orderBy(asc(orgUnits.createdAt))
    .limit(MAX_TERMS);
  terms.push(...units.map((u) => u.name));
  const own = await tx
    .select({ name: projects.name })
    .from(projects)
    .innerJoin(devices, eq(devices.id, projects.deviceId))
    .where(and(eq(devices.ownerUserId, who.userId), isNull(projects.removedAt)))
    .orderBy(asc(projects.name))
    .limit(MAX_TERMS);
  terms.push(...own.map((p) => p.name));
  return terms;
}
