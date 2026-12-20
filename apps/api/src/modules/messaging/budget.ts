import { randomUUID } from "node:crypto";
import type { MessagingScope } from "@ocw/contracts";
import { messagingDays as days, messagingGenerations as generations, type Tx } from "@ocw/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { checkExternalTurn, consumeTurn, utcDay } from "../bot-capabilities";
import type { Link } from "./leases";
import type { resolvePublicProfile } from "./profile-access";
import type { Thread } from "./routing";

export type ApprovedProfile = NonNullable<Awaited<ReturnType<typeof resolvePublicProfile>>>;
export type Generation = typeof generations.$inferSelect;
export function dayWhere(linkId: string, day: string, threadId: string | null) {
  return and(
    eq(days.linkId, linkId),
    eq(days.day, day),
    threadId === null ? isNull(days.threadId) : eq(days.threadId, threadId),
  );
}
async function ledgers(
  tx: Tx,
  l: Link,
  t: Thread,
  day: string,
  s: MessagingScope,
  additional: number | null,
) {
  for (const threadId of [t.id, null]) {
    if (additional !== null)
      await tx
        .insert(days)
        .values({ organizationId: l.organizationId, linkId: l.id, day, threadId })
        .onConflictDoNothing();
    const [row] = await tx
      .select()
      .from(days)
      .where(dayWhere(l.id, day, threadId))
      .for("update");
    if (!row) return false;
    const limit = threadId ? s.contactLimit : s.accountLimit;
    const cap = threadId ? s.contactMicroEur : s.accountMicroEur;
    if (
      row.admitted + (additional === null ? 0 : 1) > limit ||
      row.held + row.spent + (additional ?? 0) > cap
    )
      return false;
  }
  return true;
}
export async function reserveGeneration(
  tx: Tx,
  l: Link,
  t: Thread,
  inputId: string,
  p: ApprovedProfile,
  day: string,
  now: Date,
) {
  const { scope, quote, botLimit, agentId } = p;
  if (!(await ledgers(tx, l, t, day, scope, quote.maximum))) return null;
  if (!(await consumeTurn(tx, agentId, botLimit, now)).ok) return null;
  for (const threadId of [t.id, null])
    await tx
      .update(days)
      .set({ admitted: sql`admitted+1`, held: sql`held+${quote.maximum}` })
      .where(dayWhere(l.id, day, threadId));
  const [row] = await tx
    .insert(generations)
    .values({
      organizationId: l.organizationId,
      linkId: l.id,
      threadId: t.id,
      inputId,
      eventId: randomUUID(),
      agentId,
      profileId: p.id,
      cellId: l.organizationId,
      epoch: l.epoch,
      policyRevision: l.revision,
      assignment: t.revision,
      quote,
      localDay: day,
      botDay: utcDay(now),
      maximum: quote.maximum,
      expiresAt: new Date(Math.min(now.getTime() + 120000, Date.parse(quote.tariff.until))).toISOString(),
    })
    .returning();
  if (!row) throw new Error("Missing reservation");
  return row;
}
export async function withinBudget(
  tx: Tx,
  l: Link,
  t: Thread,
  g: Generation,
  p: ApprovedProfile,
  day: string,
  now: Date,
) {
  return (
    g.localDay === day &&
    g.botDay === utcDay(now) &&
    (await ledgers(tx, l, t, day, p.scope, null)) &&
    (await checkExternalTurn(tx, p.agentId, g.botDay, p.botLimit))
  );
}
