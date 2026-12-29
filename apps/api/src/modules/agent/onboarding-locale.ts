import { dictationUserPreferences, type Tx } from "@ocw/db";
import { eq } from "drizzle-orm";

/**
 * Phase 35 D-21: the language an interview of `userId` starts in, never English by default for a Spanish speaker:
 * the tag the person's browser sent with the create or the offer's start (already validated as `OnboardingLocale`),
 * else the person's saved language (their dictation language, two letters, never `auto`), else `commandHint` (the
 * `/perfil` restart's own language), else null. Read through the caller's transaction, which runs as `userId` (the
 * dictation preference is the person's own row). Never logged or audited.
 */
export async function onboardingLocaleFor(
  tx: Tx,
  userId: string,
  given: string | null | undefined,
  commandHint: string | null = null,
): Promise<string | null> {
  if (given) return given;
  const [pref] = await tx
    .select({ language: dictationUserPreferences.language })
    .from(dictationUserPreferences)
    .where(eq(dictationUserPreferences.userId, userId))
    .limit(1);
  if (pref?.language && /^[a-z]{2}$/.test(pref.language)) return pref.language;
  return commandHint;
}

/** The language a typed `/perfil` (Spanish) says by itself; `/profile` says nothing (English or Spanish speakers). */
export const profileCommandLocale = (body: string): string | null =>
  body.trim().toLowerCase() === "/perfil" ? "es" : null;
