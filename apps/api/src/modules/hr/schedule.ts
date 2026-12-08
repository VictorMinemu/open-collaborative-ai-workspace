import { CronExpressionParser } from "cron-parser";

/**
 * Phase 07.19 (D-08, D-28, HRC-06; ADR-0054): the organization's monthly HR calc instant. The calc day (1-28, so every
 * month has it) at the calc time (`HH:MM`) in the organization's IANA zone, through cron-parser with the DST semantics
 * automations pin (`automation/schedule.ts`): a local time inside a spring-forward gap runs one hour later in wall time;
 * one inside a fall-back overlap runs once, at its first occurrence.
 */

export interface HrSchedule {
  calcDay: number;
  calcTime: string;
  timeZone: string;
}

function cronOf(s: HrSchedule): string {
  const [hh, mm] = s.calcTime.split(":").map((p) => Number(p));
  return `${mm} ${hh} ${s.calcDay} * *`;
}

/** The first calc instant strictly after `after`, in the organization's zone. */
export function nextHrRunAt(s: HrSchedule, after: Date): Date {
  return CronExpressionParser.parse(cronOf(s), { tz: s.timeZone, currentDate: after, strict: false })
    .next()
    .toDate();
}

/** The period (`YYYY-MM`) a calc instant builds: the instant's local month in the organization's zone. */
export function periodOfRun(s: Pick<HrSchedule, "timeZone">, instant: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: s.timeZone,
    year: "numeric",
    month: "2-digit",
  }).formatToParts(instant);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${year}-${month}`;
}
