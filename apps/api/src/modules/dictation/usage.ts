import type { DictationEngine } from "@ocw/contracts";
import { dictationUsageRecords, type Tx, tenantOf } from "@ocw/db";
import { and, eq, gte, sql } from "drizzle-orm";

/**
 * 07.13.1.1.5 (D-05): one immutable usage row per transcription the engine processed (append-only table): the audio's
 * length, the engine, the model and whether it is billed. Never text or audio. The member's daily cap is counted from
 * these rows, per UTC day.
 */

/** Today's UTC midnight (the cap resets then; the members' copy says so). */
export function utcMidnight(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Milliseconds of audio the member dictated since today's UTC midnight, in the caller's tenant transaction. */
export async function msUsedToday(tx: Tx, userId: string, now: Date = new Date()): Promise<number> {
  const [row] = await tx
    .select({ ms: sql<string | null>`sum(${dictationUsageRecords.audioMs})` })
    .from(dictationUsageRecords)
    .where(
      and(
        eq(dictationUsageRecords.userId, userId),
        gte(dictationUsageRecords.createdAt, utcMidnight(now).toISOString()),
      ),
    );
  return Number(row?.ms ?? 0);
}

export async function recordDictationUsage(
  tx: Tx,
  input: { userId: string; engine: DictationEngine; model: string; audioMs: number; metered: boolean },
): Promise<string> {
  const [record] = await tx
    .insert(dictationUsageRecords)
    .values({
      organizationId: tenantOf(tx).organizationId,
      userId: input.userId,
      engine: input.engine,
      model: input.model,
      audioMs: Math.max(1, Math.round(input.audioMs)),
      metered: input.metered,
    })
    .returning({ id: dictationUsageRecords.id });
  if (!record) throw new Error("No dictation receipt");
  return record.id;
}
