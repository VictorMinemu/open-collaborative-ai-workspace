import type { DictationLanguage } from "@ocw/contracts";
import { dictationUserPreferences, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";

/**
 * 07.13.1.1.5 (D-03): a member's own dictation language; null = the organization default, `auto` = detect automatically
 * (opt-in only). Per caller: the row is the transaction's own user's (RESTRICTIVE `personal_owner_only` in the database
 * too), so no route can name another member.
 */

export async function loadDictationLanguage(tx: Tx, userId: string): Promise<DictationLanguage | null> {
  const [row] = await tx
    .select({ language: dictationUserPreferences.language })
    .from(dictationUserPreferences)
    .where(eq(dictationUserPreferences.userId, userId))
    .limit(1);
  return (row?.language as DictationLanguage | null | undefined) ?? null;
}

/** Upsert on (organization, member); the member is always the transaction's own user. */
export async function saveDictationLanguage(tx: Tx, language: DictationLanguage | null): Promise<void> {
  const { organizationId, userId } = tenantOf(tx);
  if (!userId) throw new Error("saveDictationLanguage needs a person's tenant transaction");
  const updatedAt = new Date().toISOString();
  await tx
    .insert(dictationUserPreferences)
    .values({ organizationId, userId, language, updatedAt })
    .onConflictDoUpdate({
      target: [dictationUserPreferences.organizationId, dictationUserPreferences.userId],
      set: { language, updatedAt },
    });
}
