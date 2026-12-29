import {
  type AppearanceChoice,
  type AppearanceUpdate,
  EMPTY_APPEARANCE,
  AppearanceChoice as Schema,
} from "@ocw/contracts";
import { personPreferences, type Tx, tenantOf } from "@ocw/db";
import { eq } from "drizzle-orm";

/**
 * ADR-0163: how the app looks for a person, in their `app.person_preferences` row (tenant isolation plus the owner
 * backstop). It follows them between computers. A look is nobody's sensitive action, so it is neither audited nor logged.
 */
export async function personAppearance(tx: Tx, userId: string): Promise<AppearanceChoice> {
  const [row] = await tx
    .select({
      theme: personPreferences.theme,
      accent: personPreferences.accent,
      font: personPreferences.font,
      textSize: personPreferences.textSize,
      chatStyle: personPreferences.chatStyle,
      clock: personPreferences.clock,
    })
    .from(personPreferences)
    .where(eq(personPreferences.userId, userId))
    .limit(1);
  return row ? Schema.parse(row) : { ...EMPTY_APPEARANCE };
}

/** Writes only the values sent; null gives one back to the company's default. */
export async function setPersonAppearance(tx: Tx, userId: string, change: AppearanceUpdate): Promise<void> {
  const set = { ...change, updatedAt: new Date().toISOString() };
  await tx
    .insert(personPreferences)
    .values({ organizationId: tenantOf(tx).organizationId, userId, ...set })
    .onConflictDoUpdate({ target: [personPreferences.organizationId, personPreferences.userId], set });
}
