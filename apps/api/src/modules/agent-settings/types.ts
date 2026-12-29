import type { SettingsArea, SettingsChange, SettingsReading } from "@ocw/contracts";
import { orgMembers, type Tx } from "@ocw/db";
import { and, eq, exists, inArray, isNull, ne, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { SettingsFact } from "./rows";

/**
 * ADR-0161: one area of settings a person changes by asking their agent. The module that owns the settings implements
 * it with the same functions its routes call, as the person: they decide the permission, validate, write and audit.
 * An area never writes in `read` or `facts`; a refusal is the `HttpError` the screen would get.
 */
export interface SettingsAreaHandler {
  /**
   * What the person may see and do here, for their agent. Never more than their own screens show them. `search` narrows
   * the lists that can be long (people, channels) by name.
   */
  read(tx: Tx, userId: string, search?: string): Promise<Omit<SettingsReading, "area" | "operations">>;
  /** The area's settings in words. A change is reviewed as the difference between two of these. */
  facts(tx: Tx, userId: string): Promise<SettingsFact[]>;
  /** Holds the settings others also write until the transaction ends, so what is compared is what is written over. */
  lock?(tx: Tx): Promise<void>;
  /** Applies the changes in order, as the person. Runs once to review (and is undone) and once when they approve. */
  apply(tx: Tx, userId: string, changes: readonly SettingsChange[]): Promise<void>;
}

export type SettingsAreas = Readonly<Record<SettingsArea, SettingsAreaHandler>>;

/** Active members' names by id. A name two active members share carries the e-mail their directory shows. */
export async function memberNames(tx: Tx, ids: readonly (string | null)[]): Promise<Map<string, string>> {
  const wanted = [...new Set(ids.filter((id) => id !== null))];
  if (wanted.length === 0) return new Map();
  const other = alias(orgMembers, "other");
  const found = await tx
    .select({
      id: orgMembers.userId,
      name: orgMembers.displayName,
      email: orgMembers.email,
      shared: exists(
        tx
          .select({ one: sql`1` })
          .from(other)
          .where(
            and(
              eq(other.organizationId, orgMembers.organizationId),
              eq(other.displayName, orgMembers.displayName),
              ne(other.userId, orgMembers.userId),
              isNull(other.deactivatedAt),
            ),
          ),
      ),
    })
    .from(orgMembers)
    .where(and(inArray(orgMembers.userId, wanted), isNull(orgMembers.deactivatedAt)));
  return new Map(found.map((m) => [m.id, m.shared && m.email ? `${m.name} (${m.email})` : m.name]));
}

/** At most five names of the people who can change what this person can't. */
export async function namesToAsk(tx: Tx, ids: readonly string[]): Promise<string[]> {
  return [...(await memberNames(tx, ids.slice(0, 5))).values()].map((name) => name.slice(0, 200));
}
