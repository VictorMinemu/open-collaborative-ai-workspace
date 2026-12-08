"use client";

import {
  addMonthsClamped,
  type HrAbsenceCalendar,
  type HrAbsenceCalendarEntry,
  type HrAbsenceType,
  isoWeekday,
  periodOf,
} from "@ocw/contracts";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { useId } from "react";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { useAbsenceCalendar, useAbsenceTypes } from "@/lib/hr-absence-queries";
import { currentPeriodIn } from "@/lib/hr-format";
import { useHrGroups, useHrSettings } from "@/lib/hr-queries";
import { absenceTypeLabel, dateIn, dayShort, monthLabel } from "@/lib/hr-time-format";
import { cn } from "@/lib/utils";
import { HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";
import { PENDING_HATCH } from "./my-time-off";
import { ManagersOnly } from "./people-directory";

/**
 * 07.20-13 (D-06, D-33): the month team calendar (Personio/BambooHR): people × days, names sticky on the left, the
 * table scrolling sideways inside its own box so the page never does at 390 px. Pending time off is hatched and says
 * "Pending", approved is solid and says its type, a half day adds "½", holidays are shaded and named for screen
 * readers; status is never colour only. Everything is `GET /hr/absences/calendar` as the server answered it, for HR
 * managers only (T-07.20-13-02); the view only clips each stored range to the month by comparing dates.
 */

export interface TeamCalendarViewProps {
  data: HrAbsenceCalendar;
  types: readonly Pick<HrAbsenceType, "key" | "label">[];
  /** Live groups for the filter. */
  groups: readonly { id: string; name: string }[];
  groupId: string | null;
  /** The organization's today (marked in the header), null when unknown. */
  today: string | null;
  /** The organization's current month, for This month (omitted = no button). */
  currentMonth?: string | null;
  /** Shown faded while another month or group loads. */
  stale?: boolean;
  onGroup: (groupId: string | null) => void;
  onMonth: (month: string) => void;
}

/** Approved time off is solid in its type's colour (white on -700 tones: AA at 10-11 px in both themes). */
const TYPE_SOLID: Record<string, string> = {
  vacation: "bg-sky-700 text-white",
  sick: "bg-rose-700 text-white",
  personal: "bg-violet-700 text-white",
  unpaid: "bg-slate-700 text-white",
};
const OTHER_SOLID = "bg-teal-700 text-white";

const PENDING_CELL =
  "bg-amber-50 text-amber-950 ring-1 ring-amber-300 ring-inset dark:bg-amber-400/10 dark:text-amber-100 dark:ring-amber-500/40";

const weekend = (date: string) => isoWeekday(date) >= 6;

/** The entry covering `date` (approved before pending when two touch it). */
function entryOn(entries: readonly HrAbsenceCalendarEntry[], date: string): HrAbsenceCalendarEntry | null {
  let found: HrAbsenceCalendarEntry | null = null;
  for (const e of entries) {
    if (e.from > date || e.to < date) continue;
    if (e.status === "approved") return e;
    found ??= e;
  }
  return found;
}

const isHalf = (e: HrAbsenceCalendarEntry, date: string) =>
  (e.halfStart && date === e.from) || (e.halfEnd && date === e.to);

function Cell({
  date,
  entry,
  holiday,
  typeLabel,
  today,
}: {
  date: string;
  entry: HrAbsenceCalendarEntry | null;
  holiday: string | null;
  typeLabel: string | null;
  today: boolean;
}) {
  const half = entry ? isHalf(entry, date) : false;
  const pending = entry !== null && entry.status !== "approved";
  const visible = entry ? `${pending ? "Pending" : typeLabel}${half ? " ½" : ""}` : (holiday ?? "");
  const spoken = [
    entry ? `${typeLabel}, ${pending ? "pending approval" : "approved"}${half ? ", half day" : ""}` : null,
    holiday ? `Holiday: ${holiday}` : null,
  ]
    .filter(Boolean)
    .join(". ");
  return (
    <td
      data-day={date}
      data-status={entry ? entry.status : undefined}
      data-holiday={holiday ? "true" : undefined}
      title={spoken || undefined}
      className={cn(
        "h-11 min-w-12 border-b border-l p-0.5 align-middle",
        (weekend(date) || holiday) && "bg-muted/60",
        today && "bg-primary/[0.06]",
      )}
    >
      {entry ? (
        <div
          className={cn(
            "relative flex h-8 items-center justify-center overflow-hidden rounded-sm text-[10px] leading-tight",
            pending ? PENDING_CELL : (TYPE_SOLID[entry.typeKey] ?? OTHER_SOLID),
            half && "mx-auto w-3/5",
          )}
        >
          {pending ? (
            <span aria-hidden className={cn("absolute inset-0 text-amber-400/45", PENDING_HATCH)} />
          ) : null}
          <span aria-hidden className="relative truncate px-0.5 font-medium">
            {visible}
          </span>
        </div>
      ) : holiday ? (
        <span aria-hidden className="block truncate px-0.5 text-center text-[10px] text-muted-foreground">
          {visible}
        </span>
      ) : null}
      {spoken ? <span className="sr-only">{spoken}</span> : null}
    </td>
  );
}

function Legend() {
  const swatch = "inline-block size-3.5 rounded-sm align-middle";
  return (
    <ul
      className="flex flex-wrap gap-x-4 gap-y-1 px-4 py-3 text-muted-foreground text-xs sm:px-5"
      aria-label="Legend"
    >
      <li className="flex items-center gap-1.5">
        <span aria-hidden className={cn(swatch, "bg-sky-700")} />
        Approved (the type)
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden className={cn(swatch, "relative overflow-hidden", PENDING_CELL)}>
          <span className={cn("absolute inset-0 text-amber-400/60", PENDING_HATCH)} />
        </span>
        Pending
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden className={cn(swatch, "border bg-muted")} />
        Holiday or weekend
      </li>
      <li>½ = half day</li>
    </ul>
  );
}

export function TeamCalendarView(props: TeamCalendarViewProps) {
  const { data, types, groups, groupId, today, currentMonth, stale, onGroup, onMonth } = props;
  const uid = useId();
  const label = monthLabel(data.month);
  const step = (n: number) => periodOf(addMonthsClamped(`${data.month}-01`, n));
  const holidayOf = new Map(data.holidays.map((h) => [`${h.calendarId}:${h.date}`, h.name]));
  const nobody = data.people.every((p) => p.entries.length === 0);

  return (
    // The requests' empty state links here (`#hr-team-calendar`).
    <div id="hr-team-calendar" className="scroll-mt-24">
      <HrSection
        title="Team calendar"
        description={label}
        testId="hr-team-calendar"
        bodyClassName="p-0 sm:p-0"
        action={
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
            <div className="flex items-center gap-1">
              <Button
                variant="outline"
                size="icon"
                className="size-11 sm:size-9"
                aria-label="Previous month"
                onClick={() => onMonth(step(-1))}
              >
                <ChevronLeft aria-hidden />
              </Button>
              {currentMonth ? (
                <Button
                  variant="outline"
                  className={cn(TOUCH, "flex-1 sm:flex-none")}
                  disabled={data.month === currentMonth}
                  onClick={() => onMonth(currentMonth)}
                >
                  This month
                </Button>
              ) : null}
              <Button
                variant="outline"
                size="icon"
                className="size-11 sm:size-9"
                aria-label="Next month"
                onClick={() => onMonth(step(1))}
              >
                <ChevronRight aria-hidden />
              </Button>
            </div>
            <div className="flex items-center gap-2">
              <label htmlFor={`${uid}-group`} className="shrink-0 font-medium text-sm">
                Group
              </label>
              <select
                id={`${uid}-group`}
                className={cn(NATIVE_SELECT, "sm:w-44")}
                value={groupId ?? ""}
                onChange={(e) => onGroup(e.target.value || null)}
              >
                <option value="">Everyone</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        }
      >
        {data.people.length === 0 ? (
          <p className="px-4 py-6 text-center text-muted-foreground text-sm sm:px-5">
            Nobody in this group yet.
          </p>
        ) : (
          <>
            {nobody ? (
              <p
                className="border-b px-4 py-3 text-muted-foreground text-sm sm:px-5"
                data-testid="hr-team-calendar-empty"
              >
                Nobody is away in {label}.
              </p>
            ) : null}
            <div
              className={cn("overflow-x-auto overscroll-x-contain transition-opacity", stale && "opacity-60")}
              data-testid="hr-team-calendar-grid"
            >
              <table className="w-max min-w-full border-separate border-spacing-0 text-sm">
                <caption className="sr-only">
                  {label}: time off per person and day. Pending requests say Pending; approved ones say their
                  type.
                </caption>
                <thead>
                  <tr>
                    <th
                      scope="col"
                      className="sticky left-0 z-20 min-w-36 border-b bg-card px-4 py-2 text-left font-medium text-muted-foreground text-xs sm:pl-5"
                    >
                      Person
                    </th>
                    {data.days.map((d) => {
                      const [weekday, day] = dayShort(d).split(" ");
                      return (
                        <th
                          scope="col"
                          key={d}
                          className={cn(
                            "min-w-12 border-b border-l px-0.5 py-1.5 text-center font-medium text-[11px] text-muted-foreground leading-tight",
                            weekend(d) && "bg-muted/60",
                            d === today && "bg-primary/10 text-foreground",
                          )}
                        >
                          <span className="block">{weekday}</span>{" "}
                          <span className="block text-sm tabular-nums">{day}</span>
                          {d === today ? <span className="sr-only"> (today)</span> : null}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                <tbody>
                  {data.people.map((p) => (
                    <tr key={p.personId} data-testid="hr-team-calendar-row">
                      <th
                        scope="row"
                        className="sticky left-0 z-10 max-w-44 truncate border-b bg-card px-4 py-1 text-left font-medium text-sm shadow-[1px_0_0_var(--border)] sm:pl-5"
                      >
                        {p.displayName}
                      </th>
                      {data.days.map((d) => {
                        const entry = entryOn(p.entries, d);
                        return (
                          <Cell
                            key={d}
                            date={d}
                            entry={entry}
                            holiday={p.calendarId ? (holidayOf.get(`${p.calendarId}:${d}`) ?? null) : null}
                            typeLabel={entry ? absenceTypeLabel(entry.typeKey, types) : null}
                            today={d === today}
                          />
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )}
        <Legend />
      </HrSection>
    </div>
  );
}

function CalendarSkeleton() {
  return (
    <div aria-busy className="grid gap-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-48 w-full" />
    </div>
  );
}

/**
 * The container: the month and group come from the URL (`?month=YYYY-MM&group=<id>`), the default month is the
 * organization's current one (its zone from HR settings, like the Month tab).
 */
export function TeamCalendar({ month, groupId }: { month: string | null; groupId: string | null }) {
  const router = useRouter();
  const settings = useHrSettings();
  const groups = useHrGroups();
  const types = useAbsenceTypes();
  const timeZone = settings.data?.timeZone;
  const known = settings.data !== undefined || settings.isError;
  const current = known ? currentPeriodIn(timeZone, new Date()) : null;
  const shown = month ?? current;
  const calendar = useAbsenceCalendar(shown ?? "", groupId, shown !== null);

  const go = (next: { month: string; groupId: string | null }) => {
    const q = new URLSearchParams({ month: next.month, ...(next.groupId ? { group: next.groupId } : {}) });
    router.replace(`/hr/absences?${q}`, { scroll: false });
  };

  if (shown === null || calendar.isPending) return <CalendarSkeleton />;
  if (calendar.isError && isApiError(calendar.error, 403)) {
    return (
      <ManagersOnly what="Only HR managers see the team calendar. Your own time off is in My HR → My time off." />
    );
  }
  if (calendar.isError) {
    return (
      <div className="rounded-2xl border bg-card">
        <ServerUnreachable
          title="Couldn't load the team calendar"
          onRetry={() => void calendar.refetch()}
          retrying={calendar.isFetching}
        />
      </div>
    );
  }

  return (
    <TeamCalendarView
      data={calendar.data}
      types={types.data ?? []}
      groups={(groups.data ?? []).filter((g) => g.archivedAt === null)}
      groupId={groupId}
      today={timeZone ? dateIn(new Date().toISOString(), timeZone) : null}
      currentMonth={current}
      stale={calendar.isPlaceholderData}
      onGroup={(g) => go({ month: calendar.data.month, groupId: g })}
      onMonth={(m) => go({ month: m, groupId })}
    />
  );
}
