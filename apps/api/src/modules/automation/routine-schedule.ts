import { AUTOMATION_LIMITS, ROUTINE_TEMPLATES, type RoutineTemplate } from "@ocw/contracts";
import { nextRuns, validateSchedule } from "./schedule";
export function routineSchedule(
  templateId: RoutineTemplate,
  timeZone: string,
  now: Date,
  cron?: string,
  minMinutes: number = AUTOMATION_LIMITS.minScheduleMinutesDefault,
) {
  const template = ROUTINE_TEMPLATES.find((t) => t.id === templateId);
  if (!template) throw new Error("Unknown routine");
  const schedule = { cron: cron ?? template.cron, timeZone };
  const check = validateSchedule(schedule, minMinutes, now);
  if (!check.ok) throw new Error(check.code);
  return { template, schedule, next: nextRuns(schedule, now, 2).map((d) => d.toISOString()) };
}
