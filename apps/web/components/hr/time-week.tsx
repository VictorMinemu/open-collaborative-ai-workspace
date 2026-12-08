"use client";

import {
  addDays,
  formatMinutes,
  type HrTimeCell,
  type HrTimeWeek,
  type HrTimeWeekRow,
  weekStart,
} from "@ocw/contracts";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useRouter } from "next/navigation";
import { type ReactNode, useId, useState } from "react";
import { ServerUnreachable } from "@/components/common/server-unreachable";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { isApiError } from "@/lib/api";
import { useHrGroups } from "@/lib/hr-queries";
import {
  anomalyLabel,
  dayShort,
  STATE_ANOMALIES,
  weekCellName,
  weekOfLabel,
  weekRangeLabel,
} from "@/lib/hr-time-format";
import { type TimeWeekQuery, useTimeWeek } from "@/lib/hr-time-queries";
import { cn } from "@/lib/utils";
import { DaySheet } from "./day-sheet";
import { HrEmptyLine, HrSection, NATIVE_SELECT, TOUCH } from "./hr-section";
import { DayTagBadge } from "./my-time";
import { ManagersOnly } from "./people-directory";

/**
 * 07.20-16 (D-06, D-20, D-33, PD-25; HRT-06): the managers' team week (Jibble): people × Mon–Sun, the server's worked
 * time per cell, a Total column against the expected, a week navigator and filters. Missing clock-outs are red, anomalies
 * amber, leave and holidays grey, the live session green, and every state is also a visible tag and part of the cell's
 * accessible name, so colour is never the only signal. A plain `<table>` that scrolls sideways inside its own box with
 * the names sticky, so the page never does at 390 px. The browser adds no minutes (T-07.20-16-02).
 */

export type WeekOnly = TimeWeekQuery["only"];

export interface TimeWeekViewProps {
  data: HrTimeWeek;
  groups: readonly { id: string; name: string }[];
  groupId: string | null;
  only: WeekOnly;
  /** `?person=<id>`: the grid shows one person (the month's attention link). */
  personFiltered: boolean;
  /** The organization's current week, for This week (null = no button). */
  thisWeek: string | null;
  /** Shown faded while another week or filter loads. */
  stale?: boolean;
  onWeek: (start: string) => void;
  onGroup: (groupId: string | null) => void;
  onOnly: (only: WeekOnly) => void;
  onShowEveryone: () => void;
  onOpen: (personId: string, date: string) => void;
}

const isWeekend = (i: number) => i >= 5;

/** The cell's tint by its most urgent state. */
function tintOf(cell: HrTimeCell): string | undefined {
  if (cell.state === "missing_out") return "bg-red-50 dark:bg-red-500/10";
  if (cell.state === "working_now" || cell.state === "on_break_now")
    return "bg-emerald-50 dark:bg-emerald-500/10";
  if (cell.anomalies.length > 0) return "bg-amber-50 dark:bg-amber-500/10";
  if (cell.state === "leave" || cell.state === "holiday") return "bg-muted/70";
  return undefined;
}

function CellTags({ cell }: { cell: HrTimeCell }) {
  const tags: ReactNode[] = [];
  if (cell.state === "missing_out") tags.push(<DayTagBadge key="missing" tag="missing_out" />);
  if (cell.state === "working_now") {
    tags.push(
      <Badge key="live" variant="success">
        Working now
      </Badge>,
    );
  }
  if (cell.state === "on_break_now") {
    tags.push(
      <Badge key="live" variant="success">
        On break
      </Badge>,
    );
  }
  if (cell.state === "no_entry") {
    tags.push(
      <Badge key="none" variant="warning">
        No entry
      </Badge>,
    );
  }
  for (const a of cell.anomalies) {
    if (STATE_ANOMALIES.has(a)) continue;
    tags.push(
      <Badge key={a} variant="warning">
        {anomalyLabel(a)}
      </Badge>,
    );
  }
  if (cell.leave) {
    tags.push(
      <Badge key="leave" variant="secondary">
        {cell.leave.half ? "Leave ½" : "Leave"}
      </Badge>,
    );
    if (cell.leave.status === "requested") {
      tags.push(
        <Badge key="pending" variant="outline">
          Pending
        </Badge>,
      );
    }
  }
  if (cell.holiday) {
    tags.push(
      <Badge key="holiday" variant="secondary">
        Holiday
      </Badge>,
    );
  }
  // Pitfall 12, T-07.20-16-04: a changed day is never silent in the grid.
  if (cell.review) {
    tags.push(
      <Badge key="review" variant="warning" data-testid="hr-time-tag-review">
        Review
      </Badge>,
    );
  } else if (cell.corrected) {
    tags.push(<DayTagBadge key="corrected" tag="corrected" />);
  }
  return tags.length > 0 ? <span className="flex flex-wrap justify-center gap-0.5">{tags}</span> : null;
}

function WeekCell({
  row,
  cell,
  today,
  weekend,
  onOpen,
}: {
  row: HrTimeWeekRow;
  cell: HrTimeCell;
  today: boolean;
  weekend: boolean;
  onOpen: (personId: string, date: string) => void;
}) {
  const hours = cell.workedMinutes !== null ? formatMinutes(cell.workedMinutes) : null;
  return (
    <td
      data-day={cell.date}
      data-state={cell.state}
      className={cn(
        "border-b border-l p-0 align-top",
        weekend && "bg-muted/40",
        today && "bg-primary/[0.04]",
      )}
    >
      <button
        type="button"
        aria-label={weekCellName(row.displayName, cell)}
        data-testid={`hr-week-cell-${row.personId}-${cell.date}`}
        onClick={() => onOpen(row.personId, cell.date)}
        className={cn(
          "flex min-h-11 w-full min-w-24 flex-col items-center justify-center gap-1 px-1.5 py-1.5 text-center outline-none transition-colors hover:bg-accent/60 focus-visible:ring-[3px] focus-visible:ring-ring/40 focus-visible:ring-inset",
          tintOf(cell),
        )}
      >
        <span
          aria-hidden
          className={cn(
            "font-medium text-sm tabular-nums",
            hours === null && "text-muted-foreground",
            cell.state === "missing_out" && "text-red-800 dark:text-red-300",
          )}
        >
          {hours ?? "—"}
        </span>
        <span aria-hidden>
          <CellTags cell={cell} />
        </span>
      </button>
    </td>
  );
}

function TotalCell({ row }: { row: HrTimeWeekRow }) {
  return (
    <td className="border-b border-l px-3 py-1.5 text-right align-middle" data-testid="hr-week-total">
      <span className="block whitespace-nowrap font-medium text-sm tabular-nums">
        {`${formatMinutes(row.totalMinutes)} / ${formatMinutes(row.expectedMinutes)}`}
      </span>
      {row.deviation ? (
        <Badge variant="warning" className="mt-1">
          {anomalyLabel(row.deviation)}
        </Badge>
      ) : null}
    </td>
  );
}

const ONLY_OPTIONS: { value: "" | NonNullable<WeekOnly>; label: string }[] = [
  { value: "", label: "Everyone" },
  { value: "anomalies", label: "With anomalies" },
  { value: "missing", label: "Missing clock-outs" },
];

function Filters(props: TimeWeekViewProps) {
  const { data, groups, groupId, only, thisWeek, onWeek, onGroup, onOnly } = props;
  const uid = useId();
  return (
    <div className="flex w-full flex-col flex-wrap gap-2 sm:flex-row sm:items-center">
      <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="icon"
          className="size-11 sm:size-9"
          aria-label="Previous week"
          onClick={() => onWeek(addDays(data.start, -7))}
        >
          <ChevronLeft aria-hidden />
        </Button>
        {thisWeek ? (
          <Button
            variant="outline"
            className={cn(TOUCH, "flex-1 sm:flex-none")}
            disabled={data.start === thisWeek}
            onClick={() => onWeek(thisWeek)}
          >
            This week
          </Button>
        ) : null}
        <Button
          variant="outline"
          size="icon"
          className="size-11 sm:size-9"
          aria-label="Next week"
          onClick={() => onWeek(addDays(data.start, 7))}
        >
          <ChevronRight aria-hidden />
        </Button>
      </div>
      <div className="flex items-center gap-2">
        <label htmlFor={`${uid}-group`} className="w-12 shrink-0 font-medium text-sm sm:w-auto">
          Group
        </label>
        <select
          id={`${uid}-group`}
          className={cn(NATIVE_SELECT, "sm:w-40")}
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
      <div className="flex items-center gap-2">
        <label htmlFor={`${uid}-only`} className="w-12 shrink-0 font-medium text-sm sm:w-auto">
          Show
        </label>
        <select
          id={`${uid}-only`}
          className={cn(NATIVE_SELECT, "sm:w-44")}
          value={only ?? ""}
          onChange={(e) => {
            const v = e.target.value;
            onOnly(v === "anomalies" || v === "missing" ? v : null);
          }}
        >
          {ONLY_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

export const EMPTY_TEAM_WEEK_LINE = "No clock entries this week.";

/** Why the grid has no row: an empty group, a filter nobody matches, or nobody employed that week. */
function nobodyLine(groupId: string | null, only: WeekOnly): string {
  if (only === "missing") return "Nobody with a missing clock-out this week.";
  if (only === "anomalies") return "Nobody with an anomaly this week.";
  if (groupId) return "Nobody in this group.";
  return "Nobody works here this week.";
}

export function TimeWeekView(props: TimeWeekViewProps) {
  const { data, groupId, only, personFiltered, stale, onShowEveryone, onOpen } = props;
  const label = weekOfLabel(data.start);
  const noEntries = data.rows.every((r) => r.cells.every((c) => c.workedMinutes === null));
  return (
    <HrSection
      title="Team time"
      description={weekRangeLabel(data.start)}
      testId="hr-time-week-grid"
      bodyClassName="p-0 sm:p-0"
      action={<Filters {...props} />}
    >
      {personFiltered ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2 text-sm sm:px-5">
          <span className="text-muted-foreground">Showing one person.</span>
          <Button variant="outline" className={TOUCH} onClick={onShowEveryone}>
            Show everyone
          </Button>
        </div>
      ) : null}
      {data.rows.length === 0 ? (
        <HrEmptyLine testId="hr-time-week-nobody">{nobodyLine(groupId, only)}</HrEmptyLine>
      ) : (
        <>
          {noEntries ? (
            <p
              className="border-b px-4 py-3 text-muted-foreground text-sm sm:px-5"
              data-testid="hr-time-week-empty"
            >
              {EMPTY_TEAM_WEEK_LINE}
            </p>
          ) : null}
          <div
            className={cn("overflow-x-auto overscroll-x-contain transition-opacity", stale && "opacity-60")}
            data-testid="hr-time-week-scroll"
          >
            <table className="w-max min-w-full border-separate border-spacing-0 text-sm">
              <caption className="sr-only">
                {label}: worked time per person and day, with the week's total against the expected hours.
              </caption>
              <thead>
                <tr>
                  <th
                    scope="col"
                    className="sticky left-0 z-20 min-w-36 border-b bg-card px-4 py-2 text-left font-medium text-muted-foreground text-xs sm:pl-5"
                  >
                    Person
                  </th>
                  {data.days.map((d, i) => (
                    <th
                      scope="col"
                      key={d}
                      className={cn(
                        "min-w-24 border-b border-l px-1 py-2 text-center font-medium text-muted-foreground text-xs",
                        isWeekend(i) && "bg-muted/40",
                        d === data.today && "bg-primary/10 text-foreground",
                      )}
                    >
                      {dayShort(d)}
                      {d === data.today ? <span className="sr-only"> (today)</span> : null}
                    </th>
                  ))}
                  <th
                    scope="col"
                    className="border-b border-l px-3 py-2 text-right font-medium text-muted-foreground text-xs"
                  >
                    Total
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <tr key={row.personId} data-testid="hr-time-week-row">
                    <th
                      scope="row"
                      className="sticky left-0 z-10 max-w-44 border-b bg-card px-4 py-1.5 text-left align-middle font-medium text-sm shadow-[1px_0_0_var(--border)] sm:pl-5"
                    >
                      <span className="block truncate">{row.displayName}</span>
                      {row.usesClock ? null : (
                        <span className="block font-normal text-muted-foreground text-xs">No clock</span>
                      )}
                    </th>
                    {row.cells.map((cell, i) => (
                      <WeekCell
                        key={cell.date}
                        row={row}
                        cell={cell}
                        today={cell.date === data.today}
                        weekend={isWeekend(i)}
                        onOpen={onOpen}
                      />
                    ))}
                    <TotalCell row={row} />
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </HrSection>
  );
}

function WeekSkeleton() {
  return (
    <div aria-busy className="grid gap-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <Skeleton className="h-6 w-40" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

/**
 * The container: the week, group, filter and person come from the URL (`?start&group&only&person`); the default week
 * is the organization's current one (the API's).
 */
export function TimeWeek({ start, groupId, only, personId }: TimeWeekQuery) {
  const router = useRouter();
  const [open, setOpen] = useState<{ personId: string; date: string } | null>(null);
  const groups = useHrGroups();
  const week = useTimeWeek({ start, groupId, only, personId });

  const go = (next: TimeWeekQuery) => {
    const q = new URLSearchParams({
      ...(next.start ? { start: next.start } : {}),
      ...(next.groupId ? { group: next.groupId } : {}),
      ...(next.only ? { only: next.only } : {}),
      ...(next.personId ? { person: next.personId } : {}),
    });
    router.replace(q.size > 0 ? `/hr/time?${q}` : "/hr/time", { scroll: false });
  };

  if (week.isPending) return <WeekSkeleton />;
  if (week.isError && isApiError(week.error, 403)) {
    return <ManagersOnly what="Only HR managers see the team's time. Your own time is in My HR → My time." />;
  }
  if (week.isError) {
    return (
      <div className="rounded-2xl border bg-card">
        <ServerUnreachable
          title="Couldn't load the team's week"
          onRetry={() => void week.refetch()}
          retrying={week.isFetching}
        />
      </div>
    );
  }
  const shown: TimeWeekQuery = { start: week.data.start, groupId, only, personId };
  return (
    <>
      <TimeWeekView
        data={week.data}
        groups={(groups.data ?? []).filter((g) => g.archivedAt === null)}
        groupId={groupId}
        only={only}
        personFiltered={personId !== null}
        thisWeek={weekStart(week.data.today)}
        stale={week.isPlaceholderData}
        onWeek={(s) => go({ ...shown, start: s })}
        onGroup={(g) => go({ ...shown, groupId: g })}
        onOnly={(o) => go({ ...shown, only: o })}
        onShowEveryone={() => go({ ...shown, personId: null })}
        onOpen={(p, d) => setOpen({ personId: p, date: d })}
      />
      {/* D-21, D-33: Punches · History with Correct and Approve/Reject; a correction or a decision invalidates
          `hrTimeKeys.all`, so this grid refetches. */}
      <DaySheet
        personId={open?.personId ?? null}
        date={open?.date ?? null}
        mode="manager"
        onClose={() => setOpen(null)}
      />
    </>
  );
}
