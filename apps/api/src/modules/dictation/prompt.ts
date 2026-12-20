import { devices, orgUnits, projects, type Tx, unitMemberships } from "@ocw/db";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import type { Core } from "../../core";

/**
 * 07.13.1.1.5 (D-03): the short `prompt` that biases the engine's spelling: a glossary of names the member is likely
 * to say (the organization's, its project units', the member's own Work Zone projects'), behind a one-word label in
 * Spanish or English. Never content from chats. Names are sanitized (no control characters or line breaks), each at
 * most 60 characters, at most 40 of them, and the whole prompt at most 600 characters; the output is only ever
 * inserted as plain text into the asker's own composer.
 *
 * Review WR-03: no example sentence. Whisper returns its prompt, or part of it, when the clip is silence or noise, and
 * a natural sentence ("Hola, ¿qué tal? …") would then land in the composer as if the member had said it. The language
 * sent to the engine already gives the accents and punctuation. What the engine answers is checked by `isNotSpeech`.
 */

const LABEL: Record<string, string> = { es: "Nombres", en: "Names" };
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
  const label = input.language ? LABEL[input.language] : undefined;
  const terms = sanitizeTerms(input.terms);
  const compose = (names: string[]) => {
    if (names.length === 0) return null;
    const list = `${names.join(", ")}.`;
    return label ? `${label}: ${list}` : list;
  };
  // Names are dropped from the end, whole, until the prompt fits.
  let prompt = compose(terms);
  while (prompt !== null && prompt.length > MAX_PROMPT_CHARS && terms.length > 0) {
    terms.pop();
    prompt = compose(terms);
  }
  return prompt;
}

/** Lowercase letters and digits, every other run of characters one space. */
const norm = (s: string) =>
  s
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/** What Whisper models write on silence or noise when nobody spoke (normalized, matched as the whole text). */
const SILENCE_PHRASES = new Set(
  [
    "Subtítulos realizados por la comunidad de Amara.org",
    "Subtítulos por la comunidad de Amara.org",
    "Subtitulado por la comunidad de Amara.org",
    "Gracias por ver el video",
    "Gracias por ver el vídeo",
    "Muchas gracias por ver el video",
    "Gracias por ver",
    "Suscríbete",
    "Thanks for watching",
    "Thank you for watching",
    "Thank you for watching please subscribe",
    "Please subscribe",
    "you",
  ].map(norm),
);

/**
 * Review WR-03 (PURE): the engine's text is not speech: blank; one of Whisper's known silence phrases (alone, or the
 * Amara.org credit anywhere); or `prompt` echoed back: the text is part of the prompt and holds its label or at least
 * two of its names. One name said alone stays speech.
 */
export function isNotSpeech(text: string, prompt: string | null): boolean {
  const said = norm(text);
  if (!said) return true;
  if (SILENCE_PHRASES.has(said) || said.includes("comunidad de amara org")) return true;
  if (!prompt) return false;
  const whole = norm(prompt);
  if (!` ${whole} `.includes(` ${said} `)) return false;
  const labelled = prompt.match(/^([^:,.]+):\s/u);
  if (labelled?.[1] && ` ${said} `.includes(` ${norm(labelled[1])} `)) return true;
  const names = (labelled ? prompt.slice(labelled[0].length) : prompt)
    .replace(/\.$/u, "")
    .split(", ")
    .map(norm)
    .filter(Boolean);
  return names.filter((name) => ` ${said} `.includes(` ${name} `)).length >= 2;
}

/**
 * The names, in order: the organization's, the member's own live Work Zone projects' (on devices they own), the
 * project units of the member's own units, then the other project units. Read in the member's own tenant transaction;
 * `buildDictationPrompt` sanitizes them and keeps the first 40.
 */
export async function dictationTerms(
  tx: Tx,
  core: Core,
  who: { organizationId: string; userId: string },
): Promise<string[]> {
  const terms: string[] = [];
  const orgName = await core.identity.organizationName(who.organizationId);
  if (orgName) terms.push(orgName);
  // Review IN-01: the member's own names first, so an organization with many project units never crowds them out.
  const own = await tx
    .select({ name: projects.name })
    .from(projects)
    .innerJoin(devices, eq(devices.id, projects.deviceId))
    .where(
      and(
        eq(devices.ownerUserId, who.userId),
        and(isNull(projects.removedAt), isNull(projects.folderPreparationId)),
      ),
    )
    .orderBy(asc(projects.name))
    .limit(MAX_TERMS);
  terms.push(...own.map((p) => p.name));
  // Then the project units in the member's own units' subtrees (theirs, or under a team or department they are in),
  // then the organization's other project units, oldest first.
  const mine = sql<boolean>`${orgUnits.path} && coalesce((select array_agg(${unitMemberships.unitId}) from ${unitMemberships} where ${unitMemberships.userId} = ${who.userId}), '{}'::uuid[])`;
  const units = await tx
    .select({ name: orgUnits.name })
    .from(orgUnits)
    .where(eq(orgUnits.kind, "project"))
    .orderBy(desc(mine), asc(orgUnits.createdAt))
    .limit(MAX_TERMS);
  terms.push(...units.map((u) => u.name));
  return terms;
}
