import { addDays, deriveDay, HR_OPEN_SESSION_MAX_HOURS } from "@ocw/contracts";
import { hrPeople, hrQuestions, hrSettings, type Tx, tenantOf } from "@ocw/db";
import { and, eq, isNotNull } from "drizzle-orm";
import type { Core } from "../../core";
import type { OnlineSet } from "../realtime";
import { liveHrAgentId } from "./access";
import { loadClockDays } from "./clock";
import { unclosedDayText } from "./time-text";
import { localNow, localTimeOf, personZone } from "./time-zone";

/**
 * Phase 07.20 (D-04, D-26, PD-04, PD-21, PD-23; ADR-0055): `hr.time_tick`, every 15 minutes (once across replicas).
 * It reads the organizations with an HR agent through `app.due_hr_time_orgs` (SECURITY DEFINER, ids only) and handles
 * each in its own user-less tenant transaction; one organization's failure is logged with the error name only and
 * never stops the others.
 *
 * The morning check: for every active person with an account whose local time (their zone, else the organization's)
 * has reached the organization's `time_check_time`, each day of the last week up to their yesterday whose session is
 * still open (PD-04: a session of yesterday under 16 h old is still live, a night shift) becomes ONE `unclosed_day`
 * question (unique per person and day, so a later tick adds nothing) and ONE `hr.time_notify { step: "unclosed_day" }`
 * job queued in the same transaction. The job posts the sentence and the one-press card (`time-notify.ts`).
 */

/** How many organizations one tick handles (the rest wait for the next quarter hour). */
const TICK_BATCH = 500;
/** How many past local days the morning check looks at. */
const LOOKBACK_DAYS = 7;
const OPEN_MAX_MS = HR_OPEN_SESSION_MAX_HOURS * 3_600_000;

export interface HrTimeTickDeps {
  /** The organization online set (the realtime module's): presence is asked only about someone not online. */
  online: Pick<OnlineSet, "onlineUserIds">;
}

export interface HrTimeTickResult {
  /** Organizations `due_hr_time_orgs` listed. */
  due: number;
  /** Unclosed-day questions asked. */
  asked: number;
  /** Organizations whose tick threw (logged, retried next quarter hour). */
  failed: number;
}

type TickCore = Pick<Core, "db" | "jobs" | "audit" | "log">;
type SettingsRow = typeof hrSettings.$inferSelect;
interface TickPerson {
  id: string;
  userId: string;
  displayName: string;
  zone: string;
  endDate: string | null;
}

/** The morning check of one person (see the file comment); returns how many questions were asked. */
async function checkPerson(
  core: TickCore,
  tx: Tx,
  p: { person: TickPerson; settings: SettingsRow; agentId: string | null; now: Date },
): Promise<number> {
  const { person, settings, now } = p;
  const local = localNow(person.zone, now);
  if (local.time < settings.timeCheckTime) return 0;
  if (person.endDate !== null && person.endDate < local.date) return 0;
  const yesterday = addDays(local.date, -1);
  const days = await loadClockDays(tx, person.id, addDays(local.date, -LOOKBACK_DAYS), yesterday);
  const nowIso = now.toISOString();
  let asked = 0;
  for (const [date, facts] of days) {
    const day = deriveDay(facts, { now: nowIso });
    if (day.status === "off" || day.openSince === null) continue;
    // PD-04: yesterday's session under 16 h old is still live (a 22:00 → 06:00 shift).
    if (date === yesterday && now.getTime() - Date.parse(day.openSince) <= OPEN_MAX_MS) continue;
    const { organizationId } = tenantOf(tx);
    const [question] = await tx
      .insert(hrQuestions)
      .values({
        organizationId,
        kind: "unclosed_day",
        personId: person.id,
        targetUserId: person.userId,
        askedByAgentId: p.agentId,
        day: date,
        text: unclosedDayText({
          displayName: person.displayName,
          date,
          clockIn: localTimeOf(day.openSince, person.zone),
        }),
        // The tick's instant: the 24 h escalation counts from the check that asked.
        createdAt: nowIso,
      })
      .onConflictDoNothing()
      .returning({ id: hrQuestions.id });
    if (!question) continue;
    await core.jobs.sendInTx(tx, "hr.time_notify", {
      organizationId,
      step: "unclosed_day",
      questionId: question.id,
      correctionId: null,
      absenceId: null,
    });
    asked++;
  }
  return asked;
}

/** One organization's quarter hour (see the file comment), in its own user-less tenant transaction. */
export async function tickHrTimeOrg(
  core: TickCore,
  _deps: HrTimeTickDeps,
  organizationId: string,
  now: Date,
): Promise<{ asked: number }> {
  return core.db.withTenant({ organizationId, userId: null }, async (tx) => {
    const [settings] = await tx.select().from(hrSettings).limit(1);
    if (!settings?.agentId) return { asked: 0 };
    const agentId = await liveHrAgentId(tx, settings.agentId);
    const people = await tx
      .select({
        id: hrPeople.id,
        userId: hrPeople.userId,
        displayName: hrPeople.displayName,
        timeZone: hrPeople.timeZone,
        endDate: hrPeople.endDate,
      })
      .from(hrPeople)
      .where(and(eq(hrPeople.status, "active"), isNotNull(hrPeople.userId)))
      .orderBy(hrPeople.id);
    let asked = 0;
    for (const row of people) {
      if (row.userId === null) continue;
      const person: TickPerson = {
        id: row.id,
        userId: row.userId,
        displayName: row.displayName,
        zone: personZone(row, settings),
        endDate: row.endDate,
      };
      asked += await checkPerson(core, tx, { person, settings, agentId, now });
    }
    return { asked };
  });
}

/**
 * One quarter hour of the time follow-up across organizations (ids only, `due_hr_time_orgs`). Safe twice in the same
 * quarter hour and on several replicas: the unique question per person and day keeps one question and one post.
 */
export async function tickHrTime(
  core: TickCore,
  deps: HrTimeTickDeps,
  now: Date = new Date(),
): Promise<HrTimeTickResult> {
  const due = await core.db.pool.query<{ organization_id: string }>(
    "select organization_id from app.due_hr_time_orgs($1)",
    [TICK_BATCH],
  );
  const out: HrTimeTickResult = { due: due.rows.length, asked: 0, failed: 0 };
  for (const row of due.rows) {
    try {
      const r = await tickHrTimeOrg(core, deps, row.organization_id, now);
      out.asked += r.asked;
    } catch (err) {
      out.failed++;
      core.log.warn(
        { organizationId: row.organization_id, err: { name: (err as Error)?.name } },
        "hr time tick failed",
      );
    }
  }
  return out;
}
